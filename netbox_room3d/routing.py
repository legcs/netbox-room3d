"""
Routes cables through a room: from a device up (or down) to a cable tray, along the trays, and back to the
other device. Lengths are millimetres. The graph is small (a room), so it is rebuilt on demand;
the shortest ways from each rack are computed once and shared by all the cables leaving it.
"""
import heapq
import math

from netbox.plugins import get_plugin_config

from .geometry import footprints_overlap, rack_dimensions


def _setting(name):
    return get_plugin_config('netbox_room3d', name)


def cable_side(placement, width, depth):
    """
    Where the cables of a rack are, from the choices made on its placement: plugged on its front or rear face,
    running up and down its right or left side (seen from the front).

    Returns (face, corner, offset): `face` is the middle of the chosen face and `corner` the point of that face
    where the cables run vertically, both as (x, y) in the plan and a little inside the walls of the rack;
    `offset` is the distance between the two.
    """
    inset = _setting('rack_side_inset')
    offset = max(width / 2 - inset, 0)
    # In the rack's own frame, X goes across it and Y from its front (negative) to its rear (positive).
    # Seen from the front, the right of the rack is the negative end of its X axis.
    local_x = offset if placement.cable_side == 'left' else -offset
    local_y = max(depth / 2 - inset, 0) * (1 if placement.cable_face == 'rear' else -1)
    angle = math.radians(placement.rotation)
    cos, sin = math.cos(angle), math.sin(angle)

    def plan(x, y):
        return placement.x + x * cos - y * sin, placement.y + x * sin + y * cos

    return plan(0, local_y), plan(local_x, local_y), offset


def _closest_on_segment(p, a, b):
    """
    Closest point to `p` on segment [a, b]: (t, point, distance), t being the position along the segment (0..1).
    """
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    squared = dx * dx + dy * dy
    t = 0.0 if not squared else max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / squared))
    point = (ax + t * dx, ay + t * dy)
    return t, point, math.hypot(p[0] - point[0], p[1] - point[1])


def _crossing(a, b, c, d):
    """
    Where segments [a, b] and [c, d] cross: (t, u) positions along each, or None. Parallel segments never cross
    here; trays lying on top of each other are joined through their vertices instead.
    """
    rx, ry = b[0] - a[0], b[1] - a[1]
    sx, sy = d[0] - c[0], d[1] - c[1]
    denominator = rx * sy - ry * sx
    if abs(denominator) < 1e-9:
        return None
    qx, qy = c[0] - a[0], c[1] - a[1]
    t = (qx * sy - qy * sx) / denominator
    u = (qx * ry - qy * rx) / denominator
    if -1e-9 <= t <= 1 + 1e-9 and -1e-9 <= u <= 1 + 1e-9:
        return min(max(t, 0.0), 1.0), min(max(u, 0.0), 1.0)
    return None


class RoomGraph:
    """
    Nodes are points of the room (x, y, z); edges are the ways a cable can go from one to the next.

    - each tray is a chain of nodes along its path;
    - trays that cross or come close to each other are joined, the difference of elevation being added;
    - each rack has a node on its top, joined to the trays above it, and one at its foot, joined to the trays
      under the floor; racks standing side by side are joined top to top.
    """
    def __init__(self, placements, trays):
        self.nodes = []        # (x, y, z)
        self.kinds = []        # 'rack' or 'tray', per node
        self.trays = []        # id of the tray of each node, None for rack nodes
        self.edges = []        # per node: list of (other node, cost)
        self.racks = {}        # rack id -> {'top': node, 'bottom': node, 'x', 'y', 'height'}
        self._trees = {}       # (rack id, end, forbidden trays) -> shortest ways from there (see _tree)

        self._stations = [[] for _ in trays]   # per tray: (segment, t, node)
        self._paths = [[tuple(point) for point in tray.path] for tray in trays]
        self._tray_objects = list(trays)

        for index in range(len(trays)):
            path = self._paths[index]
            for vertex in range(len(path)):
                self._station(index, min(vertex, len(path) - 2), 0.0 if vertex < len(path) - 1 else 1.0)

        self._join_trays()
        self._add_racks(placements)
        self._chain_trays()

    # --- construction --------------------------------------------------------------------------

    def _node(self, x, y, z, kind, tray=None):
        self.nodes.append((x, y, z))
        self.kinds.append(kind)
        self.trays.append(tray)
        self.edges.append([])
        return len(self.nodes) - 1

    def _link(self, a, b, cost):
        if a != b:
            self.edges[a].append((b, cost))
            self.edges[b].append((a, cost))

    def _station(self, tray, segment, t):
        """
        Node of `tray` at position `t` of `segment`, created on first use.
        """
        path = self._paths[tray]
        # The end of a segment is the start of the next one
        if t >= 1 - 1e-9 and segment < len(path) - 2:
            segment, t = segment + 1, 0.0
        for other_segment, other_t, node in self._stations[tray]:
            if other_segment == segment and abs(other_t - t) < 1e-6:
                return node
        (ax, ay), (bx, by) = path[segment], path[segment + 1]
        tray_object = self._tray_objects[tray]
        node = self._node(ax + t * (bx - ax), ay + t * (by - ay), tray_object.elevation, 'tray', tray_object.pk)
        self._stations[tray].append((segment, t, node))
        return node

    def _closest_on_tray(self, tray, point):
        """
        Closest point of the path of `tray` to `point`: (segment, t, distance).
        """
        path = self._paths[tray]
        best = None
        for segment in range(len(path) - 1):
            t, _point, distance = _closest_on_segment(point, path[segment], path[segment + 1])
            if best is None or distance < best[2]:
                best = (segment, t, distance)
        return best

    def _join_trays(self):
        tolerance = _setting('tray_junction_tolerance')
        count = len(self._paths)
        for i in range(count):
            for j in range(i + 1, count):
                drop = abs(self._tray_objects[i].elevation - self._tray_objects[j].elevation)
                path_i, path_j = self._paths[i], self._paths[j]
                # Paths that cross
                for si in range(len(path_i) - 1):
                    for sj in range(len(path_j) - 1):
                        hit = _crossing(path_i[si], path_i[si + 1], path_j[sj], path_j[sj + 1])
                        if hit:
                            self._link(self._station(i, si, hit[0]), self._station(j, sj, hit[1]), drop)
                # Ends and corners of one that come close to the other
                for first, second in ((i, j), (j, i)):
                    path = self._paths[first]
                    for vertex, point in enumerate(path):
                        segment, t, distance = self._closest_on_tray(second, point)
                        if distance <= tolerance:
                            own = self._station(first, min(vertex, len(path) - 2), 0.0 if vertex < len(path) - 1 else 1.0)
                            self._link(own, self._station(second, segment, t), distance + drop)

    def _add_racks(self, placements):
        reach = _setting('max_rack_to_tray')
        footprints = []
        for placement in placements:
            rack = placement.rack
            width, depth, height = rack_dimensions(rack)
            # Cables run up and down one corner of the rack, and leave it from there
            (fx, fy), (sx, sy), side = cable_side(placement, width, depth)
            top = self._node(sx, sy, height, 'rack')
            bottom = self._node(sx, sy, 0, 'rack')
            links = []
            self.racks[rack.pk] = {
                'top': top, 'bottom': bottom, 'x': placement.x, 'y': placement.y, 'height': height,
                'sx': sx, 'sy': sy, 'fx': fx, 'fy': fy, 'side': side, 'links': links,
            }
            footprints.append((rack.pk, placement.footprint))

            # Ways from the rack to each tray within reach, straight to the nearest point of the tray. They are
            # kept apart from the edges of the graph: a cable only uses the nearest tray it may enter (see route).
            for index, tray in enumerate(self._tray_objects):
                segment, t, distance = self._closest_on_tray(index, (sx, sy))
                if distance > reach:
                    continue
                overhead = tray.elevation > 0
                links.append({
                    'tray': tray.pk,
                    'end': 'top' if overhead else 'bottom',
                    'node': self._station(index, segment, t),
                    'distance': distance,
                    'cost': distance + (abs(tray.elevation - height) if overhead else abs(tray.elevation)),
                })

        # Racks standing side by side: cables can go from one to the next over their tops
        if _setting('rack_to_rack'):
            gap = _setting('rack_to_rack_gap')
            for index, (rack_id, box) in enumerate(footprints):
                grown = (box[0] - gap, box[1] - gap, box[2] + gap, box[3] + gap)
                for other_id, other_box in footprints[index + 1:]:
                    if footprints_overlap(grown, other_box, tolerance=0):
                        a, b = self.racks[rack_id], self.racks[other_id]
                        cost = math.hypot(a['sx'] - b['sx'], a['sy'] - b['sy']) + abs(a['height'] - b['height'])
                        self._link(a['top'], b['top'], cost)

    def _chain_trays(self):
        for stations in self._stations:
            ordered = sorted(stations)
            for (_s1, _t1, a), (_s2, _t2, b) in zip(ordered, ordered[1:]):
                (ax, ay, _az), (bx, by, _bz) = self.nodes[a], self.nodes[b]
                self._link(a, b, math.hypot(bx - ax, by - ay))

    # --- routing -------------------------------------------------------------------------------

    @staticmethod
    def _nearest(rack, forbidden):
        """
        Ways out of `rack`: through the nearest tray above it and the nearest tray under the floor, among those a
        cable may use; never through a farther one, even when that would make a shorter cable.
        """
        best = {}
        for link in rack['links']:
            if link['tray'] in forbidden:
                continue
            if link['end'] not in best or link['distance'] < best[link['end']]['distance']:
                best[link['end']] = link
        return list(best.values())

    def _tree(self, rack_id, end, forbidden):
        """
        Shortest ways from the top (`end` 'top') or the foot ('bottom') of a rack to every node, without the trays
        in `forbidden`: ({node: distance}, {node: previous node}). Kept, as every cable leaving that rack needs it.
        """
        key = (rack_id, end, frozenset(forbidden))
        tree = self._trees.get(key)
        if tree is not None:
            return tree
        rack = self.racks[rack_id]
        root = rack[end]
        distances = {root: 0.0}
        previous = {}
        for link in self._nearest(rack, forbidden):
            if link['end'] == end and link['cost'] < distances.get(link['node'], math.inf):
                distances[link['node']] = link['cost']
                previous[link['node']] = root
        queue = [(cost, node) for node, cost in distances.items()]
        heapq.heapify(queue)
        edges, trays = self.edges, self.trays
        while queue:
            cost, node = heapq.heappop(queue)
            if cost > distances.get(node, math.inf):
                continue
            for other, weight in edges[node]:
                if trays[other] in forbidden:
                    continue
                candidate = cost + weight
                if candidate < distances.get(other, math.inf):
                    distances[other] = candidate
                    previous[other] = node
                    heapq.heappush(queue, (candidate, other))
        tree = self._trees[key] = (distances, previous)
        return tree

    def route(self, rack_a, height_a, rack_b, height_b, forbidden=()):
        """
        Shortest way from a point at `height_a` in rack `rack_a` to a point at `height_b` in rack `rack_b`.
        Trays whose id is in `forbidden` are not used. Returns None when there is no way, otherwise
        {'length': mm, 'points': [[x, y, z], ...], 'trays': [ids], 'segments': [(tray id, node, node), ...]},
        the segments being the stretches of tray the cable lies in.
        """
        a, b = self.racks.get(rack_a), self.racks.get(rack_b)
        if a is None or b is None:
            return None

        # From the middle of the face of the device sideways to the corner of the rack, then up or down that
        # corner; the same the other way round at the far end
        start = [a['fx'], a['fy'], height_a]
        start_side = [a['sx'], a['sy'], height_a]
        end = [b['fx'], b['fy'], height_b]
        end_side = [b['sx'], b['sy'], height_b]
        if rack_a == rack_b:
            return {
                'length': 2 * a['side'] + abs(height_a - height_b),
                'points': [[round(v) for v in point] for point in (start, start_side, end_side, end)],
                'trays': [],
                'segments': [],
            }

        # Shortest ways from the top and from the foot of rack A, computed once per rack, end and set of forbidden
        # trays (see _tree), then joined with the height of the device
        start_top = a['side'] + max(a['height'] - height_a, 0)
        start_bottom = a['side'] + max(height_a, 0)
        tree_top = self._tree(rack_a, 'top', forbidden)
        tree_bottom = self._tree(rack_a, 'bottom', forbidden)

        def distance(node):
            return min(start_top + tree_top[0].get(node, math.inf), start_bottom + tree_bottom[0].get(node, math.inf))

        up, down = max(b['height'] - height_b, 0) + b['side'], max(height_b, 0) + b['side']
        # (length, last node before the rack or None, node of the rack)
        exits = [
            (distance(b['top']) + up, -1, b['top']),
            (distance(b['bottom']) + down, -1, b['bottom']),
        ]
        for link in self._nearest(b, forbidden):
            inside = up if link['end'] == 'top' else down
            exits.append((distance(link['node']) + link['cost'] + inside, link['node'], b[link['end']]))
        length, through, node = min(exits)
        if math.isinf(length):
            return None

        # The way back follows the tree the last node was reached from
        first = node if through == -1 else through
        top_way = start_top + tree_top[0].get(first, math.inf)
        previous = tree_top[1] if top_way <= start_bottom + tree_bottom[0].get(first, math.inf) else tree_bottom[1]
        chain = [first]
        while chain[-1] in previous:
            chain.append(previous[chain[-1]])
        chain.reverse()
        if through != -1:
            chain.append(node)

        points = [start, start_side]
        for index, node in enumerate(chain):
            x, y, z = self.nodes[node]
            if index:
                px, py, pz = self.nodes[chain[index - 1]]
                # Draw the run at the elevation of the tray, and the change of level as a vertical drop
                if math.hypot(x - px, y - py) > 1 and abs(z - pz) > 1:
                    if self.kinds[chain[index - 1]] == 'rack':
                        points.append([px, py, z])
                    else:
                        points.append([x, y, pz])
            points.append([x, y, z])
        points.append(end_side)
        points.append(end)

        trays = []
        for node in chain:
            tray = self.trays[node]
            if tray is not None and tray not in trays:
                trays.append(tray)
        segments = [
            (self.trays[a], min(a, b), max(a, b))
            for a, b in zip(chain, chain[1:])
            if self.trays[a] is not None and self.trays[a] == self.trays[b]
        ]
        return {
            'length': length,
            'points': [[round(v) for v in point] for point in points],
            'trays': trays,
            'segments': segments,
        }
