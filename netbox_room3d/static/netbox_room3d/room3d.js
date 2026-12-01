// 3D view and editors of a room.
// Draws the scene served by /api/plugins/room3d/rooms/<id>/scene/ and saves layouts to .../rooms/<id>/layout/.
// Scene lengths are millimetres; the viewer works in metres. Room X -> three x, room Y -> three z, up -> three y.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const MM = 0.001;
const RAIL_WIDTH = 0.4826; // 19 inches
const RACK_UNIT = 44.45;   // millimetres
const HISTORY_LIMIT = 100;

const $ = (id) => document.getElementById(id);
const host = $('room3d');
const statusEl = $('room3d-status');
const tipEl = $('room3d-tip');
const infoEl = $('room3d-info');
const infoTitle = $('room3d-info-title');
const infoBody = $('room3d-info-body');

// Texts of the interface, translated by the server (see js_strings.py); English when there is no translation
const I18N = JSON.parse(document.getElementById('room3d-i18n')?.textContent || '{}');

function t(text, values) {
  let out = I18N[text] || text;
  if (values) {
    for (const [key, value] of Object.entries(values)) out = out.replaceAll(`{${key}}`, value);
  }
  return out;
}

const FACES = { front: t('front'), rear: t('rear') };
const SIDES = { right: t('right side'), left: t('left side') };

// Numbers in the language of the page
// NetBox keeps <html lang="en">: the language of the user comes from the server
const LANG = host?.dataset.lang || document.documentElement.lang || navigator.language || 'en';
const numberFormats = new Map();

function fmt(value, digits = 0) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  let format = numberFormats.get(digits);
  if (!format) {
    format = new Intl.NumberFormat(LANG, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    numberFormats.set(digits, format);
  }
  return format.format(value);
}

// A length in metres, with the tenth when it has one
function metres(value) {
  if (value === null || value === undefined) return '—';
  return `${fmt(value, Number.isInteger(value) ? 0 : 1)} m`;
}

// A length in millimetres, shown in metres
function fmtMm(mm, digits = 2) {
  return `${fmt(mm / 1000, digits)} m`;
}

// What the page shares between its parts, set up in main()
const app = {
  viewer: null, cables: null, overview: null, measure: null, guides: null,
  editor: null, trayEditor: null, trayTool: null, mode: null,
};

// Display preferences, kept between visits
const PREFS_KEY = 'netbox_room3d.view';
const prefs = { labels: true, walls: true, trays: true, cables: true, colour: 'role', side: true };
try {
  Object.assign(prefs, JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'));
} catch (error) {
  // unreadable preferences: the defaults do
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (error) {
    // private browsing: preferences last as long as the page
  }
}

const REDUCED_MOTION = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function isDark() {
  return document.documentElement.getAttribute('data-bs-theme') === 'dark';
}

function palette() {
  return isDark()
    ? { background: 0x151a23, floor: 0x1e2530, grid: 0x334052, wall: 0x5d6b80, frame: 0x4a5566, edge: 0x8794a8,
        post: 0x3a4250, plinth: 0x232932, front: 0x4c9aff, device: 0x6c7789, deviceEdge: 0x07090c,
        selected: 0xffc233, collision: 0xff4d4d, hidden: 0x6b7686, selectGlow: 0x6a4a00, hoverGlow: 0x23303f,
        tray: 0xd9a441, cable: 0x35c9b4, cableSelected: 0xff5ad1, draft: 0xffc233, measure: 0xf59f00 }
    : { background: 0xeef1f5, floor: 0xdfe4ea, grid: 0xc3cad4, wall: 0x8a96a8, frame: 0x5b6573, edge: 0x1f2630,
        post: 0x3a424f, plinth: 0x262c35, front: 0x206bc4, device: 0x8c97a8, deviceEdge: 0x1b2028,
        selected: 0xe08a00, collision: 0xd63939, hidden: 0x9aa3b0, selectGlow: 0x5c3c00, hoverGlow: 0x202a38,
        tray: 0xb07a1c, cable: 0x0c8f7f, cableSelected: 0xd6249f, draft: 0xe08a00, measure: 0xe08a00 };
}

// Colours NetBox gives by name (statuses)
const NAMED_COLOURS = {
  red: '#d63939', orange: '#f76707', yellow: '#f59f00', green: '#2fb344', teal: '#0ca678', cyan: '#17a2b8',
  blue: '#206bc4', indigo: '#4263eb', purple: '#ae3ec9', pink: '#d6336c', gray: '#868e96', grey: '#868e96',
  black: '#232e3c', white: '#f1f3f5', 'light-gray': '#adb5bd', 'dark-gray': '#495057', 'dark-red': '#9c1c1c',
};

function namedColour(name) {
  return NAMED_COLOURS[name] || NAMED_COLOURS.gray;
}

function cssColour(value) {
  return typeof value === 'number' ? `#${value.toString(16).padStart(6, '0')}` : value;
}

// Occupancy of a rack, in three bands
const OCCUPANCY_BANDS = [[50, '#2fb344', '< 50 %'], [80, '#f59f00', '50 – 80 %'], [Infinity, '#d63939', '≥ 80 %']];

function occupancyColour(percent) {
  return OCCUPANCY_BANDS.find(([limit]) => percent < limit)[1];
}

const COLOUR_MODES = ['role', 'occupancy', 'status'];

// Colour of the panels of a rack, and of a device, in the colour mode of the view
function rackColour(rack, mode, colors) {
  if (mode === 'occupancy') return occupancyColour(rack.utilization);
  if (mode === 'status') return namedColour(rack.status_color);
  return rack.color || colors.frame;
}

function deviceColour(device, mode, colors) {
  if (mode === 'occupancy') return colors.device;
  if (mode === 'status') return namedColour(device.status_color);
  return device.color || colors.device;
}

function escapeHtml(value) {
  const div = document.createElement('div');
  div.textContent = value == null ? '' : String(value);
  return div.innerHTML;
}

// ---------------------------------------------------------------------------------------------
// Geometry of the plan (millimetres)
// ---------------------------------------------------------------------------------------------

function footprintSize(rack) {
  return rack.rotation === 90 || rack.rotation === 270 ? [rack.depth, rack.width] : [rack.width, rack.depth];
}

function footprint(rack) {
  const [w, d] = footprintSize(rack);
  return [rack.x - w / 2, rack.y - d / 2, rack.x + w / 2, rack.y + d / 2];
}

function overlap(a, b, tolerance = 1) {
  return Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > tolerance
    && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > tolerance;
}

// Move the centre of `rack` to (x, y): snap its top-left corner to the grid, keep it inside the room
function settle(rack, x, y, room, step) {
  const [w, d] = footprintSize(rack);
  const place = (centre, size, limit) => {
    let low = centre - size / 2;
    if (step > 0) low = Math.round(low / step) * step;
    low = Math.min(Math.max(low, 0), Math.max(limit - size, 0));
    return Math.round(low + size / 2);
  };
  rack.x = place(x, w, room.width);
  rack.y = place(y, d, room.depth);
}

// Free space around a rack, up to the walls or the nearest rack on each side:
// {left: [from, to], right, back, front} along X (left, right) and Y (back = towards Y 0, front = towards Y max)
function clearances(rack, racks, hidden, room) {
  const [x0, y0, x1, y1] = footprint(rack);
  let left = 0, right = room.width, back = 0, front = room.depth;
  const others = racks.filter((other) => other !== rack).map(footprint).concat(hidden);
  for (const [a0, b0, a1, b1] of others) {
    const acrossY = Math.min(b1, y1) - Math.max(b0, y0) > 1;
    const acrossX = Math.min(a1, x1) - Math.max(a0, x0) > 1;
    if (acrossY && a1 <= x0 + 1) left = Math.max(left, a1);
    if (acrossY && a0 >= x1 - 1) right = Math.min(right, a0);
    if (acrossX && b1 <= y0 + 1) back = Math.max(back, b1);
    if (acrossX && b0 >= y1 - 1) front = Math.min(front, b0);
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  return [
    [[left, cy], [x0, cy]],
    [[x1, cy], [right, cy]],
    [[cx, back], [cx, y0]],
    [[cx, y1], [cx, front]],
  ];
}

// ---------------------------------------------------------------------------------------------
// Scene objects
// ---------------------------------------------------------------------------------------------

// The 12 edges of a box, appended to `out` as pairs of points
function pushBoxEdges(out, cx, cy, cz, w, h, d) {
  const x = w / 2, y = h / 2, z = d / 2;
  const corner = (sx, sy, sz) => [cx + sx * x, cy + sy * y, cz + sz * z];
  for (const s of [-1, 1]) {
    for (const r of [-1, 1]) {
      out.push(...corner(-1, s, r), ...corner(1, s, r));
      out.push(...corner(s, -1, r), ...corner(s, 1, r));
      out.push(...corner(s, r, -1), ...corner(s, r, 1));
    }
  }
}

function makeRoom(room, colors) {
  const group = new THREE.Group();
  const w = room.width * MM, d = room.depth * MM, h = room.height * MM;

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(w, d),
    new THREE.MeshStandardMaterial({ color: colors.floor, roughness: 0.95 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(w / 2, 0, d / 2);
  floor.receiveShadow = true;
  group.add(floor);

  // Floor tiles, starting from the room origin
  const tile = room.tile_size * MM;
  const points = [];
  for (let x = 0; x <= w + 1e-6; x += tile) points.push(x, 0.002, 0, x, 0.002, d);
  for (let z = 0; z <= d + 1e-6; z += tile) points.push(0, 0.002, z, w, 0.002, z);
  group.add(new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(points, 3)),
    new THREE.LineBasicMaterial({ color: colors.grid, transparent: true, opacity: 0.6 })
  ));

  // Walls: outline of the volume plus faint faces seen from inside only
  const walls = new THREE.Group();
  walls.name = 'walls';
  const box = new THREE.BoxGeometry(w, h, d);
  const outline = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: colors.wall }));
  outline.position.set(w / 2, h / 2, d / 2);
  walls.add(outline);
  const faces = new THREE.Mesh(
    box,
    new THREE.MeshBasicMaterial({ color: colors.wall, transparent: true, opacity: 0.07, side: THREE.BackSide,
                                  depthWrite: false })
  );
  faces.position.copy(outline.position);
  walls.add(faces);
  group.add(walls);

  // Origin and axes, so that X and Y of the placements can be read off the view
  const axes = new THREE.Group();
  axes.name = 'axes';
  const arrow = (dir, color) => new THREE.ArrowHelper(dir, new THREE.Vector3(0, 0.01, 0), 0.6, color, 0.12, 0.08);
  axes.add(arrow(new THREE.Vector3(1, 0, 0), 0xd63939));
  axes.add(arrow(new THREE.Vector3(0, 0, 1), 0x2fb344));
  group.add(axes);

  return group;
}

function makeRack(rack, colors, mode) {
  const group = new THREE.Group();
  const w = rack.width * MM, d = rack.depth * MM, h = rack.height * MM;
  const rails = rack.rails_height * MM;
  const base = Math.max((h - rails) / 2, 0);

  // Local frame: x across the rack, z along its depth with the front at -z.
  // The body is the translucent volume of the rack; it is what the pointer picks.
  const baseOpacity = mode === 'role' ? (rack.color ? 0.2 : 0.12) : 0.34;
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshStandardMaterial({ color: rackColour(rack, mode, colors), transparent: true, opacity: baseOpacity,
                                     roughness: 0.6, depthWrite: false })
  );
  body.position.y = h / 2;
  body.userData = { kind: 'rack', data: rack, rack };
  group.add(body);

  // Frame: four posts, a roof frame and a plinth
  const frame = new THREE.MeshStandardMaterial({ color: colors.post, roughness: 0.7, metalness: 0.2 });
  const post = 0.03;
  const addBox = (sx, sy, sz, x, y, z, material = frame) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), material);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  };
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) addBox(post, h, post, sx * (w - post) / 2, h / 2, sz * (d - post) / 2);
  }
  for (const sz of [-1, 1]) addBox(w, post, post, 0, h - post / 2, sz * (d - post) / 2);
  for (const sx of [-1, 1]) addBox(post, post, d, sx * (w - post) / 2, h - post / 2, 0);
  addBox(w, Math.min(0.06, base || 0.06), d, 0, Math.min(0.06, base || 0.06) / 2, 0,
         new THREE.MeshStandardMaterial({ color: colors.plinth, roughness: 0.9 }));

  // Outline, coloured when the rack is selected or collides with another in the layout editor
  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
    new THREE.LineBasicMaterial({ color: colors.edge, transparent: true, opacity: 0.3 })
  );
  edges.position.y = h / 2;
  edges.name = 'edges';
  group.add(edges);

  // Front: a strip on the floor in front of the rack and a bar along the top of the front face
  const frontMaterial = new THREE.MeshBasicMaterial({ color: colors.front });
  const strip = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.05), frontMaterial);
  strip.rotation.x = -Math.PI / 2;
  strip.position.set(0, 0.004, -d / 2 - 0.045);
  group.add(strip);
  const bar = new THREE.Mesh(new THREE.BoxGeometry(w * 0.7, 0.012, 0.012), frontMaterial);
  bar.position.set(0, h + 0.008, -d / 2 + post / 2);
  group.add(bar);

  // Corner the cables of the rack run along: right or left seen from the front, on the front or rear face
  const cornerX = (w / 2 - 0.04) * (rack.cable_side === 'left' ? 1 : -1);
  const cornerZ = (d / 2 - 0.04) * (rack.cable_face === 'rear' ? 1 : -1);
  const riser = new THREE.Mesh(
    new THREE.CylinderGeometry(0.008, 0.008, h * 0.96, 6),
    new THREE.MeshBasicMaterial({ color: colors.cable, transparent: true, opacity: 0.7 })
  );
  riser.position.set(cornerX, h / 2, cornerZ);
  group.add(riser);

  // Devices: a box each, their face a little lighter, and their edges drawn so that stacked ones stay apart
  const deviceWidth = Math.min(RAIL_WIDTH, w * 0.9);
  const edgePoints = [];
  for (const device of rack.devices) {
    const dh = Math.max(device.height * MM - 0.003, 0.01);
    const dd = (device.full_depth ? 0.9 : 0.45) * d;
    const colour = new THREE.Color(deviceColour(device, mode, colors));
    const side = new THREE.MeshStandardMaterial({ color: colour, roughness: 0.6, metalness: 0.1 });
    const face = new THREE.MeshStandardMaterial({ color: colour.clone().offsetHSL(0, -0.05, 0.1), roughness: 0.45 });
    // Faces of a box: +x, -x, +y, -y, +z (rear), -z (front)
    const facing = device.face === 'rear' ? 4 : 5;
    const materials = [side, side, side, side, side, side];
    materials[facing] = face;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(deviceWidth, dh, dd), materials);
    const inset = 0.03 * d;
    const z = device.full_depth
      ? 0
      : device.face === 'rear' ? d / 2 - inset - dd / 2 : -d / 2 + inset + dd / 2;
    const y = base + device.offset * MM + device.height * MM / 2;
    mesh.position.set(0, y, z);
    mesh.castShadow = true;
    mesh.userData = { kind: 'device', data: device, rack };
    group.add(mesh);
    pushBoxEdges(edgePoints, 0, y, z, deviceWidth + 0.001, dh + 0.001, dd + 0.001);
  }
  if (edgePoints.length) {
    group.add(new THREE.LineSegments(
      new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(edgePoints, 3)),
      new THREE.LineBasicMaterial({ color: colors.deviceEdge, transparent: true, opacity: 0.55 })
    ));
  }

  const anchor = new THREE.Object3D();
  anchor.position.set(0, h + 0.06, 0);
  anchor.name = 'labelAnchor';
  group.add(anchor);

  group.userData = { rack, body, baseOpacity };
  group.position.set(rack.x * MM, 0, rack.y * MM);
  group.rotation.y = -THREE.MathUtils.degToRad(rack.rotation);
  return group;
}

// A cable tray: one box per segment of its path, at its elevation
function makeTray(tray, colors) {
  const group = new THREE.Group();
  const width = tray.width * MM, depth = tray.depth * MM;
  const y = tray.elevation * MM + depth / 2;
  const material = new THREE.MeshStandardMaterial({ color: colors.tray, transparent: true, opacity: 0.55,
                                                    roughness: 0.7, depthWrite: false });
  const edgeMaterial = new THREE.LineBasicMaterial({ color: colors.tray });
  for (let i = 0; i < tray.path.length - 1; i++) {
    const [ax, ay] = tray.path[i], [bx, by] = tray.path[i + 1];
    const dx = (bx - ax) * MM, dz = (by - ay) * MM;
    // Extended by half a width at each end, so that corners are filled
    const geometry = new THREE.BoxGeometry(Math.hypot(dx, dz) + width, depth, width);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set((ax + bx) / 2 * MM, y, (ay + by) / 2 * MM);
    mesh.rotation.y = -Math.atan2(dz, dx);
    mesh.userData = { kind: 'tray', data: tray };
    group.add(mesh);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry), edgeMaterial);
    edges.position.copy(mesh.position);
    edges.rotation.copy(mesh.rotation);
    group.add(edges);
  }
  group.userData = { tray: tray.id, materials: [material, edgeMaterial] };
  return group;
}

// Where the name of a tray is shown: above the middle of its longest segment
function trayLabelPoint(tray) {
  let best = 0, at = [tray.path[0][0], tray.path[0][1]];
  for (let i = 0; i < tray.path.length - 1; i++) {
    const [ax, ay] = tray.path[i], [bx, by] = tray.path[i + 1];
    const length = Math.hypot(bx - ax, by - ay);
    if (length > best) { best = length; at = [(ax + bx) / 2, (ay + by) / 2]; }
  }
  return new THREE.Vector3(at[0] * MM, (tray.elevation + tray.depth) * MM + 0.02, at[1] * MM);
}

// Colour of a tray from how full it is: over the limit, close to it (three quarters), or fine
function fillColour(report, colors) {
  if (!report) return colors.tray;
  if (report.over) return colors.collision;
  return report.fill >= report.max_fill * 0.75 ? colors.selected : colors.tray;
}

// Scene point of a route point [x, y, z] in millimetres
function routePoint([x, y, z]) {
  return new THREE.Vector3(x * MM, z * MM, y * MM);
}

// A thick line through `points`: one cylinder per segment
function makeTube(points, radius, color, opacity = 1) {
  const group = new THREE.Group();
  const material = new THREE.MeshBasicMaterial({ color, transparent: opacity < 1, opacity });
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    const length = a.distanceTo(b);
    if (length < 1e-6) continue;
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 8), material);
    mesh.position.copy(a).add(b).multiplyScalar(0.5);
    mesh.quaternion.setFromUnitVectors(up, b.clone().sub(a).normalize());
    group.add(mesh);
  }
  for (const point of points) {
    const joint = new THREE.Mesh(new THREE.SphereGeometry(radius, 8, 8), material);
    joint.position.copy(point);
    group.add(joint);
  }
  return group;
}

// Floor area taken by a rack the user is not allowed to see
function makeHidden(item, colors) {
  const [x0, y0, x1, y1] = item.footprint;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry((x1 - x0) * MM, (y1 - y0) * MM),
    new THREE.MeshBasicMaterial({ color: colors.hidden, transparent: true, opacity: 0.5 })
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set((x0 + x1) / 2 * MM, 0.003, (y0 + y1) / 2 * MM);
  return mesh;
}

// A dimension line on the floor between two plan points (millimetres), with a tick at each end
function makeDimension(a, b, colour, height = 0.015) {
  const A = new THREE.Vector3(a[0] * MM, height, a[1] * MM);
  const B = new THREE.Vector3(b[0] * MM, height, b[1] * MM);
  const along = B.clone().sub(A);
  if (along.length() < 1e-6) return new THREE.Group();
  along.normalize();
  const tick = new THREE.Vector3(-along.z, 0, along.x).multiplyScalar(0.07);
  const geometry = new THREE.BufferGeometry().setFromPoints([
    A, B, A.clone().add(tick), A.clone().sub(tick), B.clone().add(tick), B.clone().sub(tick),
  ]);
  const line = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: colour, depthTest: false, transparent: true }));
  line.renderOrder = 15;
  return line;
}

// ---------------------------------------------------------------------------------------------
// Labels: HTML elements kept over points of the scene, crisp at any zoom
// ---------------------------------------------------------------------------------------------

function isShown(object) {
  for (let node = object; node; node = node.parent) if (!node.visible) return false;
  return true;
}

class LabelLayer {
  constructor(el) {
    this.el = el;
    this.items = [];
    this.point = new THREE.Vector3();
  }

  // `anchor`: an Object3D followed as it moves, or a Vector3. `visible`: a function, or nothing for always.
  add(anchor, html, { cls = '', tag = 'scene', visible = null, centred = false } = {}) {
    const node = document.createElement('div');
    node.className = `room3d-label ${cls}`;
    node.innerHTML = html;
    node.style.display = 'none';
    this.el.appendChild(node);
    const item = { node, anchor, tag, visible, centred, shown: false };
    this.items.push(item);
    return item;
  }

  clear(tag) {
    this.items = this.items.filter((item) => {
      if (item.tag !== tag) return true;
      item.node.remove();
      return false;
    });
  }

  update(camera, width, height) {
    for (const item of this.items) {
      let show = !item.visible || item.visible();
      if (show) {
        if (item.anchor.isObject3D) {
          show = isShown(item.anchor);
          item.anchor.getWorldPosition(this.point);
        } else {
          this.point.copy(item.anchor);
        }
        this.point.project(camera);
        if (this.point.z > 1 || Math.abs(this.point.x) > 1.1 || Math.abs(this.point.y) > 1.1) show = false;
      }
      if (!show) {
        if (item.shown) { item.node.style.display = 'none'; item.shown = false; }
        continue;
      }
      if (!item.shown) { item.node.style.display = ''; item.shown = true; }
      const x = (this.point.x + 1) / 2 * width, y = (1 - this.point.y) / 2 * height;
      item.node.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, ${item.centred ? '-50%' : '-100%'})`;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------------------------

// Two picked meshes stand for the same thing (the segments of a tray, for instance)
function sameItem(a, b) {
  return Boolean(a && b) && a.userData.kind === b.userData.kind && a.userData.data.id === b.userData.data.id;
}

// The WebGL renderer, with fewer demands each time the browser refuses: some browsers (hardware acceleration off,
// graphics driver on their block list, too many 3D pages open) only give a plain context, or none at all.
class WebGLUnavailable extends Error {}

function createRenderer() {
  if (localStorage.getItem('room3d.noWebGL')) throw new WebGLUnavailable('WebGL disabled for testing');
  const attempts = [
    { antialias: true },
    { antialias: false, powerPreference: 'default' },
    { antialias: false, powerPreference: 'low-power', precision: 'mediump', failIfMajorPerformanceCaveat: false },
  ];
  let last;
  for (const options of attempts) {
    try {
      return new THREE.WebGLRenderer(options);
    } catch (error) {
      last = error;
      console.warn('Room 3D: WebGL refused with', options, error);
    }
  }
  throw new WebGLUnavailable(last?.message || 'WebGL');
}

// Stands in for the viewer when there is no 3D: the tables of the page still work, the view does nothing
function flatViewer(data) {
  const state = {
    flat: true, data, colourMode: 'role', show: {}, cables: [], selectedCable: null, selectedKey: null,
    selectedMesh: null, linkCables: null, cableFilter: null, onSelect: null, pickables: [], groups: new Map(),
  };
  return new Proxy(state, {
    get(target, key) {
      if (key in target || typeof key === 'symbol') return target[key];
      return () => null;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
}

class Viewer {
  constructor(el) {
    this.el = el;
    this.renderer = createRenderer();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    el.appendChild(this.renderer.domElement);
    this.canvas = this.renderer.domElement;
    // The graphics driver can take the context back (driver reset, too many 3D pages): say so, rebuild on return
    this.canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      statusEl.textContent = t('3D display interrupted by the browser, waiting for it to come back…');
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      if (this.data) {
        this.build(this.data, false);
        describe(this.data);
      }
    });
    // Leaving the page gives the context back at once, so that browsing NetBox does not pile them up
    window.addEventListener('pagehide', () => {
      this.renderer.dispose();
      this.renderer.forceContextLoss();
    });

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.05, 500);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.01;
    this.controls.addEventListener('change', () => this.requestRender());
    // Taking the camera in hand stops a move under way
    this.controls.addEventListener('start', () => { this.anim = null; });

    this.labels = new LabelLayer($('room3d-labels'));
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this.pickables = [];
    this.groups = new Map();
    this.trayLabels = new Map();
    this.attached = new Set();   // objects of the tools (measures, dimensions) kept across rebuilds
    this.show = { labels: prefs.labels, walls: prefs.walls, trays: prefs.trays, cables: prefs.cables };
    this.colourMode = COLOUR_MODES.includes(prefs.colour) ? prefs.colour : 'role';
    this.selectedMesh = null;
    this.selectedKey = null;
    this.hoverMesh = null;
    this.pending = false;
    this.anim = null;
    this.cables = [];
    this.selectedCable = null;
    this.hoverCableId = null;
    this.linkCables = null;       // cables of the selected end-to-end link
    this.hoverLinkCables = null;  // cables of the link under the pointer in the table
    this.cableFilter = null;
    this.draft = null;

    // Hooks set by the tray drawing tool
    this.onFloorClick = null;  // ([x, y], event) => void
    this.onFloorMove = null;   // ([x, y], event) => void

    // Hooks set by the editors
    this.onPick = null;        // (userData or null) => void, replaces the read-only details
    this.onDragStart = null;   // (rack) => bool, true to start dragging it
    this.onDrag = null;        // (rack, x, y) => void, plan millimetres
    this.onDragEnd = null;     // (rack, moved) => void
    this.afterBuild = null;
    this.onSelect = null;      // (userData or null) => void, after a read-only selection
    this.tool = null;          // {down, move, up, click, hover}: a tool that takes the pointer

    new ResizeObserver(() => this.resize()).observe(el);
    // Capture phase, so that a drag of a rack is claimed before the camera controls see the event
    el.addEventListener('pointerdown', (e) => this.onDown(e), true);
    el.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    window.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', (e) => this.onUp(e));
    this.canvas.addEventListener('pointerleave', () => {
      tipEl.style.display = 'none';
      this.setHover(null);
      $('room3d-coords').textContent = '';
    });

    // Follow NetBox's light / dark switch
    new MutationObserver(() => { if (this.data) this.build(this.data, false); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-bs-theme'] });
  }

  // Objects of the tools stay in the scene when it is rebuilt
  attach(object) {
    this.attached.add(object);
    this.scene?.add(object);
    this.requestRender();
  }

  detach(object) {
    this.attached.delete(object);
    object.parent?.remove(object);
    this.requestRender();
  }

  build(data, resetCamera = true) {
    this.data = data;
    this.colors = palette();
    const mode = this.colourMode;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.colors.background);
    this.pickables = [];
    this.groups = new Map();
    this.trayLabels = new Map();
    this.selectedMesh = null;
    this.hoverMesh = null;
    this.labels.clear('scene');

    const room = data.room;
    const w = room.width * MM, d = room.depth * MM, h = room.height * MM;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x556070, 1.45));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(w * 0.2, Math.max(h, 3) * 2.4, d * 1.15);
    sun.target.position.set(w / 2, 0, d / 2);
    sun.castShadow = true;
    const reach = Math.hypot(w, d) * 0.6 + 1;
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.1, far: 80 });
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    this.scene.add(sun, sun.target);

    this.roomGroup = makeRoom(room, this.colors);
    this.scene.add(this.roomGroup);
    const axesShown = () => this.show.labels;
    this.labels.add(new THREE.Vector3(0.78, 0.02, 0), 'X', { cls: 'room3d-label-axis', visible: axesShown, centred: true });
    this.labels.add(new THREE.Vector3(0, 0.02, 0.78), 'Y', { cls: 'room3d-label-axis', visible: axesShown, centred: true });
    for (const item of data.hidden || []) this.scene.add(makeHidden(item, this.colors));

    for (const rack of data.racks) {
      const group = makeRack(rack, this.colors, mode);
      this.scene.add(group);
      this.groups.set(rack.id, group);
      group.traverse((o) => { if (o.userData && o.userData.kind) this.pickables.push(o); });
      const extra = mode === 'occupancy' ? `<span class="room3d-label-extra">${fmt(rack.utilization)} %</span>` : '';
      this.labels.add(group.getObjectByName('labelAnchor'), `${escapeHtml(rack.name)}${extra}`,
                      { visible: () => this.show.labels });
    }

    this.trayGroup = new THREE.Group();
    for (const tray of data.trays || []) this.addTray(tray);
    this.scene.add(this.trayGroup);
    this.colourTrays();

    this.cableGroup = new THREE.Group();
    this.scene.add(this.cableGroup);
    this.drawCables();
    this.setDraft(this.draft);
    for (const object of this.attached) this.scene.add(object);

    this.applyToggles();
    if (resetCamera) this.setView('iso', false);
    this.resize();

    // A rebuild (new colours, saved changes) keeps the read-only selection
    if (this.selectedKey && !this.onPick && !this.tool && !this.onFloorClick) {
      const mesh = this.findMesh(this.selectedKey.kind, this.selectedKey.id);
      if (mesh) this.select(mesh);
      else this.select(null);
    }
    if (this.afterBuild) this.afterBuild();
  }

  addTray(tray) {
    const group = makeTray(tray, this.colors);
    this.trayGroup.add(group);
    group.traverse((o) => { if (o.userData && o.userData.kind) this.pickables.push(o); });
    const label = this.trayLabels.get(tray.id);
    if (label) {
      label.anchor = trayLabelPoint(tray);
    } else {
      this.trayLabels.set(tray.id, this.labels.add(trayLabelPoint(tray), escapeHtml(tray.name), {
        cls: 'room3d-label-tray', visible: () => this.show.labels && this.show.trays,
      }));
    }
    return group;
  }

  findMesh(kind, id) {
    return this.pickables.find((object) => object.userData.kind === kind && object.userData.data.id === id) || null;
  }

  // What the camera frames for a picked mesh: the whole rack, the device, the whole tray
  focusTarget(mesh) {
    if (!mesh) return null;
    if (mesh.userData.kind === 'rack') return this.groups.get(mesh.userData.data.id) || mesh;
    if (mesh.userData.kind === 'tray') return mesh.parent;
    return mesh;
  }

  // Fill of the trays, from the cable report: {tray id: {fill, max_fill, over, cables, ...}}
  setTrayReport(trays) {
    this.trayReport = new Map(trays.map((tray) => [tray.id, tray]));
    for (const tray of this.data.trays || []) tray.report = this.trayReport.get(tray.id) || null;
    if (this.scene) this.colourTrays();
  }

  colourTrays() {
    if (!this.trayGroup) return;
    for (const group of this.trayGroup.children) {
      const report = this.trayReport ? this.trayReport.get(group.userData.tray) : null;
      const tray = (this.data.trays || []).find((item) => item.id === group.userData.tray);
      if (tray) tray.report = report || null;
      for (const material of group.userData.materials) material.color.setHex(fillColour(report, this.colors));
    }
    this.requestRender();
  }

  // Routes of the cables
  setCables(cables) {
    this.cables = cables;
    if (!cables.some((cable) => cable.id === this.selectedCable)) this.selectedCable = null;
    if (this.scene) this.drawCables();
  }

  // Ids of the only cables to draw, or null for all
  setCableFilter(ids) {
    this.cableFilter = ids;
    if (this.scene) this.drawCables();
  }

  selectCable(id) {
    this.selectedCable = id;
    this.drawCables();
  }

  hoverCable(id) {
    if (id === this.hoverCableId) return;
    this.hoverCableId = id;
    if (this.scene) this.drawCables();
  }

  // The cables of an end-to-end link, highlighted together (ids, or null)
  selectLink(ids) {
    this.linkCables = ids ? new Set(ids) : null;
    if (this.scene) this.drawCables();
  }

  hoverLink(ids) {
    const key = ids ? ids.join(',') : null;
    if (key === this.hoverLinkKey) return;
    this.hoverLinkKey = key;
    this.hoverLinkCables = ids ? new Set(ids) : null;
    if (this.scene) this.drawCables();
  }

  // Thin lines for all cables; with a filter, only the filtered ones, thicker;
  // the cable under the pointer in the table and the selected one stand out
  drawCables() {
    this.cableGroup.clear();
    const material = new THREE.LineBasicMaterial({ color: this.colors.cable, transparent: true, opacity: 0.85 });
    for (const cable of this.cables) {
      if (cable.points.length < 2) continue;
      const points = cable.points.map(routePoint);
      const outside = this.cableFilter && !this.cableFilter.has(cable.id);
      let object;
      if (cable.id === this.selectedCable) {
        object = makeTube(points, 0.025, this.colors.cableSelected);
      } else if (cable.id === this.hoverCableId) {
        object = makeTube(points, 0.02, this.colors.cableSelected, 0.7);
      } else if (this.linkCables?.has(cable.id)) {
        object = makeTube(points, 0.022, this.colors.cableSelected);
      } else if (this.hoverLinkCables?.has(cable.id)) {
        object = makeTube(points, 0.02, this.colors.cableSelected, 0.7);
      } else if (outside) {
        continue;
      } else if (this.cableFilter) {
        object = makeTube(points, 0.012, this.colors.cable);
      } else {
        object = new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), material);
        object.name = 'route';
      }
      if (!object.name) object.name = 'highlight';
      this.cableGroup.add(object);
    }
    this.applyCableToggle();
  }

  applyCableToggle() {
    // Highlighted cables stay visible when the others are hidden
    for (const child of this.cableGroup.children) child.visible = this.show.cables || child.name === 'highlight';
    this.requestRender();
  }

  // Path being drawn by the tray tool: plan points in millimetres, drawn just above the floor
  setDraft(points) {
    this.draft = points;
    if (this.draftGroup) this.scene.remove(this.draftGroup);
    this.draftGroup = null;
    if (points && points.length) {
      this.draftGroup = makeTube(points.map(([x, y]) => new THREE.Vector3(x * MM, 0.03, y * MM)), 0.03,
                                 this.colors.draft);
      this.scene.add(this.draftGroup);
    }
    this.requestRender();
  }

  applyToggles() {
    this.trayGroup.visible = this.show.trays;
    this.applyCableToggle();
    this.roomGroup.getObjectByName('walls').visible = this.show.walls;
    this.roomGroup.getObjectByName('axes').visible = this.show.labels;
    for (const input of document.querySelectorAll('[data-room3d-toggle]')) {
      input.checked = Boolean(this.show[input.dataset.room3dToggle]);
    }
    Object.assign(prefs, this.show);
    savePrefs();
    this.requestRender();
  }

  setColourMode(mode) {
    this.colourMode = COLOUR_MODES.includes(mode) ? mode : 'role';
    prefs.colour = this.colourMode;
    savePrefs();
    if (this.data) this.build(this.data, false);
  }

  // --- camera ----------------------------------------------------------------------------------

  setView(name, animate = true) {
    const { width, depth, height } = this.data.room;
    const w = width * MM, d = depth * MM, h = height * MM;
    const span = Math.max(w, d);
    const views = {
      iso: [new THREE.Vector3(w / 2 - span * 0.6, span * 0.8, d / 2 + span * 0.95),
            new THREE.Vector3(w / 2, Math.min(h, 2.2) / 2, d / 2)],
      top: [new THREE.Vector3(w / 2, span * 1.45, d / 2 + 0.001), new THREE.Vector3(w / 2, 0, d / 2)],
      front: [new THREE.Vector3(w / 2, h * 0.5, d / 2 + span * 1.5), new THREE.Vector3(w / 2, Math.min(h, 2.2) / 2, d / 2)],
    };
    const [position, target] = views[name] || views.iso;
    this.moveCamera(position, target, animate);
  }

  moveCamera(position, target, animate = true) {
    if (!animate || REDUCED_MOTION) {
      this.anim = null;
      this.camera.position.copy(position);
      this.controls.target.copy(target);
      this.controls.update();
      this.requestRender();
      return;
    }
    this.anim = {
      from: [this.camera.position.clone(), this.controls.target.clone()],
      to: [position, target],
      start: null,
      duration: 450,
    };
    this.requestRender();
  }

  // Bring `object` in the middle of the view, close enough to fill it, from the current direction
  focus(object) {
    if (!object) return;
    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(sphere.radius, 0.35);
    const distance = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.1;
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    if (direction.y < 0.3) { direction.y = 0.3; direction.normalize(); }
    this.moveCamera(sphere.center.clone().add(direction.multiplyScalar(distance)), sphere.center.clone());
  }

  // F: what is selected, in the view, in an editor, or the whole room
  focusSelection() {
    let target = this.focusTarget(this.selectedMesh);
    if (!target && app.editor?.active && app.editor.selectedId !== null) target = this.groups.get(app.editor.selectedId);
    if (!target && app.trayEditor?.active && app.trayEditor.selectedId !== null) {
      target = this.focusTarget(this.findMesh('tray', app.trayEditor.selectedId));
    }
    if (target) this.focus(target);
    else this.setView('iso');
  }

  resize() {
    const width = this.el.clientWidth, height = this.el.clientHeight;
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  requestRender() {
    if (this.pending || !this.scene) return;
    this.pending = true;
    requestAnimationFrame((time) => {
      this.pending = false;
      let moving = false;
      if (this.anim) {
        const anim = this.anim;
        if (anim.start === null) anim.start = time;
        const k = Math.min(1, (time - anim.start) / anim.duration);
        const eased = 1 - (1 - k) ** 3;
        this.camera.position.lerpVectors(anim.from[0], anim.to[0], eased);
        this.controls.target.lerpVectors(anim.from[1], anim.to[1], eased);
        if (k >= 1) this.anim = null;
        moving = true;
      }
      moving = this.controls.update() || moving;
      this.renderer.render(this.scene, this.camera);
      this.labels.update(this.camera, this.canvas.clientWidth, this.canvas.clientHeight);
      if (moving) this.requestRender();
    });
  }

  // --- racks in the layout editor ----------------------------------------------------------------

  // Move the 3D group of a rack to the position held in its data
  syncRack(rack) {
    const group = this.groups.get(rack.id);
    if (!group) return;
    group.position.set(rack.x * MM, 0, rack.y * MM);
    group.rotation.y = -THREE.MathUtils.degToRad(rack.rotation);
    this.requestRender();
  }

  // Colour the outline of each rack: normal, selected or in collision
  markRacks(selectedId, collisions) {
    for (const [id, group] of this.groups) {
      const state = collisions.has(id) ? 'collision' : id === selectedId ? 'selected' : null;
      const edges = group.getObjectByName('edges');
      edges.material.color.setHex(state === 'collision' ? this.colors.collision
        : state ? this.colors.selected : this.colors.edge);
      edges.material.opacity = state ? 1 : 0.3;
      group.userData.body.material.opacity = group.userData.baseOpacity + (state ? 0.18 : 0);
    }
    this.requestRender();
  }

  // --- pointer -----------------------------------------------------------------------------------

  setRay(event) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    // Objects moved or created since the last frame have not been positioned yet: do it before aiming at them
    this.camera.updateMatrixWorld();
    this.scene.updateMatrixWorld();
    this.raycaster.setFromCamera(this.pointer, this.camera);
  }

  pick(event, preferDevices = true) {
    this.setRay(event);
    // While racks are being moved, trays are not in the way; hidden trays cannot be picked
    const pickables = this.pickables.filter((object) => (
      object.userData.kind !== 'tray' || (this.show.trays && !this.onDragStart)
    ));
    const hits = this.raycaster.intersectObjects(pickables, false);
    if (!hits.length) return null;
    // A device inside a rack wins over the translucent body of the rack around it
    return ((preferDevices && hits.find((hit) => hit.object.userData.kind === 'device')) || hits[0]).object;
  }

  // Where the pointer hits the horizontal plane at `height` millimetres, in plan millimetres
  planePoint(event, height) {
    this.setRay(event);
    const point = new THREE.Vector3();
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -height * MM);
    if (!this.raycaster.ray.intersectPlane(plane, point)) return null;
    return [point.x / MM, point.z / MM];
  }

  // Draw one tray again after its data changed, leaving the rest of the scene alone
  rebuildTray(tray) {
    const old = this.trayGroup.children.find((group) => group.userData.tray === tray.id);
    if (old) {
      this.trayGroup.remove(old);
      this.pickables = this.pickables.filter((object) => object.parent !== old);
    }
    const group = this.addTray(tray);
    this.requestRender();
    return group;
  }

  // Where the pointer hits the floor, in plan millimetres
  floorPoint(event) {
    this.setRay(event);
    const point = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(this.floorPlane, point)) return null;
    return [point.x / MM, point.z / MM];
  }

  // Position of the pointer on the floor, in the status bar
  showCoords(event) {
    const room = this.data?.room;
    const point = room ? this.floorPoint(event) : null;
    const el = $('room3d-coords');
    if (!point || point[0] < 0 || point[1] < 0 || point[0] > room.width || point[1] > room.depth) {
      el.textContent = '';
      return;
    }
    el.textContent = `X ${fmt(point[0])}  Y ${fmt(point[1])} mm`;
  }

  // Lighting of a picked mesh: selected, under the pointer, or neither
  paint(mesh) {
    const hex = sameItem(mesh, this.selectedMesh) ? this.colors.selectGlow
      : sameItem(mesh, this.hoverMesh) ? this.colors.hoverGlow : 0x000000;
    for (const material of [].concat(mesh.material)) material.emissive?.setHex(hex);
  }

  setHover(mesh) {
    if (sameItem(mesh, this.hoverMesh) || mesh === this.hoverMesh) return;
    const old = this.hoverMesh;
    this.hoverMesh = mesh;
    if (old) this.paint(old);
    if (mesh) this.paint(mesh);
    this.requestRender();
  }

  onDown(event) {
    if (event.target !== this.canvas || event.button !== 0) return;
    this.down = [event.clientX, event.clientY];
    if (this.tool) {
      // The tool takes the gesture when it starts on something of its own; otherwise the camera moves
      if (this.tool.down(event)) {
        this.toolDrag = true;
        this.controls.enabled = false;
      }
      return;
    }
    if (!this.onDragStart) return;
    const object = this.pick(event, false);
    if (!object) return;
    const rack = object.userData.rack;
    const point = this.floorPoint(event);
    if (!point || !this.onDragStart(rack)) return;
    this.drag = { rack, dx: rack.x - point[0], dy: rack.y - point[1], moved: false, started: false };
    this.controls.enabled = false;
  }

  onMove(event) {
    if (event.target === this.canvas && this.data) this.showCoords(event);
    if (this.toolDrag) {
      this.tool.move(event);
      tipEl.style.display = 'none';
      return;
    }
    if (this.tool) {
      if (event.target === this.canvas) this.canvas.style.cursor = this.tool.hover(event) || '';
      tipEl.style.display = 'none';
      return;
    }
    if (this.drag) {
      const point = this.floorPoint(event);
      if (!point) return;
      if (!this.drag.started) {
        if (Math.hypot(event.clientX - this.down[0], event.clientY - this.down[1]) < 4) return;
        this.drag.started = true;
      }
      this.drag.moved = true;
      this.onDrag(this.drag.rack, point[0] + this.drag.dx, point[1] + this.drag.dy);
      tipEl.style.display = 'none';
      return;
    }
    if (event.target !== this.canvas) return;
    if (this.onFloorMove) {
      const point = this.floorPoint(event);
      if (point) this.onFloorMove(point, event);
      tipEl.style.display = 'none';
      this.canvas.style.cursor = 'crosshair';
      return;
    }
    // Nothing is picked while the camera turns
    if (event.buttons) return;
    const object = this.pick(event, !this.onDragStart);
    this.setHover(object);
    if (!object) {
      tipEl.style.display = 'none';
      this.canvas.style.cursor = '';
      return;
    }
    const { kind, data, rack } = object.userData;
    tipEl.textContent = this.onDragStart
      ? rack.name
      : kind === 'device' ? `${data.name} — ${rack.name} U${data.position}` : data.name;
    const rect = this.el.getBoundingClientRect();
    tipEl.style.left = `${event.clientX - rect.left + 14}px`;
    tipEl.style.top = `${event.clientY - rect.top + 14}px`;
    tipEl.style.display = 'block';
    this.canvas.style.cursor = this.onDragStart ? 'move' : 'pointer';
  }

  onUp(event) {
    if (this.toolDrag) {
      this.toolDrag = false;
      this.controls.enabled = true;
      this.down = null;
      if (this.tool) this.tool.up(event);
      return;
    }
    if (this.drag) {
      const { rack, moved } = this.drag;
      this.drag = null;
      this.controls.enabled = true;
      this.onDragEnd(rack, moved);
      this.down = null;
      return;
    }
    if (event.target !== this.canvas || !this.down) return;
    // Ignore the end of a camera drag
    const still = Math.hypot(event.clientX - this.down[0], event.clientY - this.down[1]) <= 4;
    this.down = null;
    if (!still) return;
    if (this.tool) {
      this.tool.click(event);
      return;
    }
    if (this.onFloorClick) {
      const point = this.floorPoint(event);
      if (point) this.onFloorClick(point, event);
      return;
    }
    const object = this.pick(event, !this.onDragStart);
    if (this.onPick) this.onPick(object ? object.userData : null);
    else this.select(object);
  }

  onDoubleClick(event) {
    if (event.target !== this.canvas || this.onFloorClick || (this.tool && this.tool !== app.trayEditor)) return;
    const object = this.pick(event, !this.onDragStart);
    if (object) this.focus(this.focusTarget(object));
  }

  // Read-only selection of a rack, a device or a tray
  select(object) {
    const previous = this.selectedMesh;
    this.selectedMesh = object;
    this.selectedKey = object ? { kind: object.userData.kind, id: object.userData.data.id } : null;
    if (previous) this.paint(previous);
    if (object) this.paint(object);
    if (!object) infoEl.classList.add('d-none');
    else showInfo(object.userData);
    if (this.onSelect) this.onSelect(object ? object.userData : null);
    this.requestRender();
  }

  // Details shown again with fresh data (cables loaded, lengths written)
  refreshDetails() {
    if (this.selectedMesh && !this.onPick && !this.tool && !this.onFloorClick) showInfo(this.selectedMesh.userData);
  }
}

// Select a rack, a device or a tray from elsewhere on the page (tables, side panel), and frame it
function selectItem(kind, id, focus = true) {
  const viewer = app.viewer;
  if (app.mode) return;
  const mesh = viewer.findMesh(kind, id);
  if (!mesh) return;
  if (kind === 'tray' && !viewer.show.trays) {
    viewer.show.trays = true;
    viewer.applyToggles();
  }
  viewer.select(mesh);
  if (focus) viewer.focus(viewer.focusTarget(mesh));
  $('room3d-card').scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'nearest' });
}

// ---------------------------------------------------------------------------------------------
// Cables: state of each one, shared by the side panel and the table
// ---------------------------------------------------------------------------------------------

const CABLE_STATUS = {
  no_device: t('An end is not on a device'),
  outside: t('An end is outside this room'),
  no_route: t('No tray joins the two racks'),
};

// Lengths in metres are compared to the tenth, the precision they are computed with
function sameLength(a, b) {
  return a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(a - b) < 0.05;
}

// What a cable needs: {key: problem | unsynced | info | ok, icon, cls, text, rank}
function cableState(cable) {
  if (cable.status === 'no_route') {
    return { key: 'problem', icon: 'mdi-alert-outline', cls: 'text-danger', text: CABLE_STATUS.no_route, rank: 0 };
  }
  if (cable.status !== 'ok') {
    return { key: 'info', icon: 'mdi-information-outline', cls: 'text-secondary', text: CABLE_STATUS[cable.status] || cable.status, rank: 3 };
  }
  if (cable.too_long) {
    return { key: 'problem', icon: 'mdi-alert', cls: 'text-danger',
             text: t('Over the {n} m this type allows', { n: fmt(cable.max_length) }), rank: 0 };
  }
  if (cable.short) {
    return { key: 'problem', icon: 'mdi-alert', cls: 'text-danger', text: t('Shorter than the route'), rank: 0 };
  }
  if (cable.current === null || cable.current === undefined) {
    return { key: 'unsynced', icon: 'mdi-circle-outline', cls: 'text-warning', text: t('No length in NetBox yet'), rank: 1 };
  }
  if (!sameLength(cable.current, cable.length)) {
    return { key: 'unsynced', icon: 'mdi-sync', cls: 'text-warning', text: t('Differs from the computed length'), rank: 1 };
  }
  return { key: 'ok', icon: 'mdi-check-circle-outline', cls: 'text-success', text: t('Up to date'), rank: 2 };
}

// What an end-to-end link needs: {key: problem | unsynced | ok, icon, cls, text}
function linkState(link) {
  if (!link.complete) {
    return { key: 'problem', icon: 'mdi-link-variant-off', cls: 'text-warning', text: t('The path does not reach another device') };
  }
  if (link.too_long) {
    return { key: 'problem', icon: 'mdi-alert', cls: 'text-danger',
             text: t('Longer than the {n} m the link allows', { n: fmt(link.max_length) }) };
  }
  if (link.over_loss) {
    return { key: 'problem', icon: 'mdi-alert', cls: 'text-danger',
             text: t('Loss of {loss} dB, over the {max} dB allowed', { loss: fmt(link.loss, 2), max: fmt(link.max_loss, 1) }) };
  }
  if (link.too_many_connections) {
    return { key: 'problem', icon: 'mdi-alert', cls: 'text-danger',
             text: t('More than {n} connections', { n: fmt(link.max_connections) }) };
  }
  if (link.unknown) {
    return { key: 'unsynced', icon: 'mdi-help-circle-outline', cls: 'text-warning',
             text: tn(link.unknown, '{n} cable without a length', '{n} cables without a length') };
  }
  return { key: 'ok', icon: 'mdi-check-circle-outline', cls: 'text-success', text: t('Within limits') };
}

// End-to-end links listed in the side panel; `isHere(end)` tells the end on the selected object
function linkList(links, isHere) {
  return `<div class="list-group list-group-flush room3d-cable-list">${links.map((link) => {
    const state = linkState(link);
    const other = isHere(link.a) ? link.b : link.a;
    const name = other ? `${other.device_name} ${other.port}` : t('nothing at the end');
    const length = link.length !== null ? metres(link.length) : '—';
    return `<button type="button" class="list-group-item list-group-item-action d-flex align-items-center gap-2 px-1 py-1" data-link="${escapeHtml(link.id)}">`
      + `<i class="mdi ${state.icon} ${state.cls}" title="${escapeHtml(state.text)}"></i>`
      + `<span class="text-truncate flex-fill">${escapeHtml(name)}</span>`
      + `<span class="text-secondary text-nowrap">${tn(link.cable_ids.length, '{n} cable', '{n} cables')} · ${length}</span></button>`;
  }).join('')}</div>`;
}

// ---------------------------------------------------------------------------------------------
// Side panel: details of what is selected
// ---------------------------------------------------------------------------------------------

const KIND_LABELS = { rack: t('Rack'), device: t('Device'), tray: t('Cable tray') };

function attr(label, value) {
  if (value === null || value === undefined || value === '') return '';
  return `<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`;
}

function swatch(colour) {
  return `<span class="room3d-swatch" style="background:${escapeHtml(cssColour(colour))}"></span>`;
}

function statusBadge(label, colourName) {
  if (!label) return '';
  return `<span class="badge text-white" style="background:${namedColour(colourName)}">${escapeHtml(label)}</span>`;
}

function bar(percent, colour) {
  return `<div class="room3d-bar" title="${fmt(percent)} %"><div style="width:${Math.min(100, Math.max(0, percent))}%;background:${colour}"></div></div>`;
}

// Front elevation of a rack, its devices clickable
function rackElevation(rack) {
  const units = rack.u_height || 42;
  const px = Math.max(4, Math.min(9, Math.floor(300 / units)));
  const start = rack.starting_unit || 1;
  const ticks = [];
  for (let k = 0; k < units; k++) {
    const number = rack.desc_units ? start + units - 1 - k : start + k;
    if (number % 5 === 0 || k === 0) {
      ticks.push(`<span class="room3d-elev-u" style="bottom:${(k + 0.5) * px}px">${number}</span>`);
    }
  }
  const viewer = app.viewer;
  const devices = rack.devices.map((device) => {
    const bottom = device.offset / RACK_UNIT * px;
    const height = Math.max(device.u_height * px - 1, 2);
    const rear = device.face === 'rear' && !device.full_depth;
    const colour = cssColour(deviceColour(device, viewer.colourMode, viewer.colors));
    const title = `${device.name} — U${fmt(device.position)} (${fmt(device.u_height)}U${rear ? `, ${FACES.rear}` : ''})`;
    const selected = viewer.selectedKey?.kind === 'device' && viewer.selectedKey.id === device.id;
    return `<button type="button" class="room3d-elev-dev${rear ? ' rear' : ''}${selected ? ' active' : ''}" `
      + `style="bottom:${bottom.toFixed(1)}px;height:${height}px;--dev:${escapeHtml(colour)}" `
      + `data-select="device:${device.id}" title="${escapeHtml(title)}">`
      + `${height >= 11 ? `<span>${escapeHtml(device.name)}</span>` : ''}</button>`;
  }).join('');
  return `<div class="room3d-elev-wrap"><div class="room3d-elev" style="height:${units * px}px;--u:${px}px">${ticks.join('')}${devices}</div></div>`;
}

// Cables listed in the side panel; `other(cable)` gives the end to name, the one away from the selection
function cableList(cables, other) {
  if (!app.cables?.loaded) return `<div class="text-secondary small">${t('Loading…')}</div>`;
  if (!cables.length) return `<div class="text-secondary small">${t('No cable.')}</div>`;
  const items = cables.slice(0, 60).map((cable) => {
    const state = cableState(cable);
    const end = other ? other(cable) : null;
    const name = end
      ? `${end.name}${end.rack ? ` (${end.rack})` : ''}`
      : `${cable.a?.name || '—'} ↔ ${cable.b?.name || '—'}`;
    return `<button type="button" class="list-group-item list-group-item-action d-flex align-items-center gap-2 px-1 py-1" data-cable="${cable.id}">`
      + `<i class="mdi ${state.icon} ${state.cls}" title="${escapeHtml(state.text)}"></i>`
      + `<span class="text-truncate flex-fill" title="${escapeHtml(cable.label)}">${escapeHtml(name)}</span>`
      + `<span class="text-secondary text-nowrap">${cable.status === 'ok' ? metres(cable.length) : '—'}</span></button>`;
  }).join('');
  const more = cables.length > 60 ? `<div class="text-secondary small mt-1">${t('{n} more in the table', { n: cables.length - 60 })}</div>` : '';
  return `<div class="list-group list-group-flush room3d-cable-list">${items}</div>${more}`;
}

function detailActions(kind, data) {
  const buttons = [
    `<button type="button" class="btn btn-sm" data-action="focus"><i class="mdi mdi-crosshairs-gps"></i> ${t('Centre')}</button>`,
  ];
  if (kind === 'rack' && $('room3d-edit')) {
    buttons.push(`<button type="button" class="btn btn-sm" data-action="move-rack" data-id="${data.id}"><i class="mdi mdi-cursor-move"></i> ${t('Move')}</button>`);
  }
  if (kind === 'tray' && $('room3d-trayedit')) {
    buttons.push(`<button type="button" class="btn btn-sm" data-action="edit-tray" data-id="${data.id}"><i class="mdi mdi-vector-polyline-edit"></i> ${t('Edit')}</button>`);
  }
  buttons.push(`<a class="btn btn-sm" href="${escapeHtml(data.url)}"><i class="mdi mdi-open-in-new"></i> ${t('Open in NetBox')}</a>`);
  return `<div class="d-flex flex-wrap gap-1 mt-3">${buttons.join('')}</div>`;
}

// The links with an end on the selected object, when there are any
function linksSection(isHere) {
  const links = (app.cables?.links || []).filter((link) => isHere(link.a) || isHere(link.b));
  if (!links.length) return '';
  return `<div class="room3d-subtitle">${t('End-to-end links')} (${links.length})</div>${linkList(links, isHere)}`;
}

function rackDetails(rack) {
  const viewer = app.viewer;
  const cables = (app.cables?.cables || []).filter((cable) => [cable.a, cable.b].some((end) => end?.rack_id === rack.id));
  const other = (cable) => (cable.a?.rack_id === rack.id ? cable.b : cable.a) || cable.b;
  const occupancy = `${fmt(rack.used_u)} / ${fmt(rack.u_height)} U · ${fmt(rack.utilization)} %${bar(rack.utilization, occupancyColour(rack.utilization))}`;
  return `<table class="room3d-attrs">`
    + attr(t('Role'), rack.role ? `${swatch(rack.color || viewer.colors.frame)}${escapeHtml(rack.role)}` : null)
    + attr(t('Status'), statusBadge(rack.status_label, rack.status_color))
    + attr(t('Occupancy'), occupancy)
    + attr(t('Size'), `${fmt(rack.width)} × ${fmt(rack.depth)} × ${fmt(rack.height)} mm`)
    + attr(t('Position'), `X ${fmt(rack.x)} · Y ${fmt(rack.y)} mm · ${fmt(rack.rotation)}°`)
    + attr(t('Cables leave from'), `${escapeHtml(FACES[rack.cable_face])}, ${escapeHtml(SIDES[rack.cable_side])}`)
    + `</table>`
    + `<div class="room3d-subtitle">${t('Front elevation')}</div>${rackElevation(rack)}`
    + `<div class="room3d-subtitle">${t('Cables')} (${cables.length})</div>${cableList(cables, other)}`
    + linksSection((end) => end?.rack_id === rack.id)
    + detailActions('rack', rack);
}

function deviceDetails(device, rack) {
  const cables = (app.cables?.cables || []).filter((cable) => [cable.a, cable.b].some((end) => end?.device === device.id));
  const other = (cable) => (cable.a?.device === device.id ? cable.b : cable.a) || cable.b;
  const viewer = app.viewer;
  return `<table class="room3d-attrs">`
    + attr(t('Rack'), `<a href="#" data-select="rack:${rack.id}">${escapeHtml(rack.name)}</a>`)
    + attr(t('Position'), `U${fmt(device.position)} · ${fmt(device.u_height)}U · ${escapeHtml(FACES[device.face] || device.face)}`)
    + attr(t('Model'), escapeHtml(device.model))
    + attr(t('Role'), device.role ? `${swatch(device.color || viewer.colors.device)}${escapeHtml(device.role)}` : null)
    + attr(t('Status'), statusBadge(device.status_label, device.status_color))
    + `</table>`
    + `<div class="room3d-subtitle">${t('Cables')} (${cables.length})</div>${cableList(cables, other)}`
    + linksSection((end) => end?.device === device.id)
    + detailActions('device', device);
}

function trayDetails(tray) {
  const report = tray.report;
  const cables = (app.cables?.cables || []).filter((cable) => cable.trays.includes(tray.id));
  const fill = report
    ? `${fmt(report.fill, 1)} % <span class="text-secondary">${escapeHtml(t('of {n} % allowed', { n: fmt(report.max_fill) }))}</span>`
      + bar(100 * report.fill / report.max_fill, report.over ? '#d63939' : report.fill >= report.max_fill * 0.75 ? '#f59f00' : '#2fb344')
    : null;
  return `<table class="room3d-attrs">`
    + attr(t('Type'), escapeHtml(tray.type))
    + attr(t('Carries'), escapeHtml(tray.category_label))
    + attr(t('Fill'), fill)
    + attr(t('Elevation'), `${fmt(tray.elevation)} mm`)
    + attr(t('Section'), `${fmt(tray.width)} × ${fmt(tray.depth)} mm`)
    + attr(t('Length'), fmtMm(tray.length))
    + `</table>`
    + `<div class="room3d-subtitle">${t('Cables')} (${cables.length})</div>${cableList(cables, null)}`
    + detailActions('tray', tray);
}

function showInfo({ kind, data, rack }) {
  infoTitle.innerHTML = `<span class="badge bg-secondary-lt me-2">${escapeHtml(KIND_LABELS[kind])}</span>`
    + `<a href="${escapeHtml(data.url)}">${escapeHtml(data.name)}</a>`;
  infoBody.innerHTML = kind === 'device' ? deviceDetails(data, rack) : kind === 'tray' ? trayDetails(data) : rackDetails(data);
  infoEl.classList.remove('d-none');
}

// Clicks in the details: other objects, cables, actions
infoBody.addEventListener('click', (event) => {
  const viewer = app.viewer;
  const select = event.target.closest('[data-select]');
  if (select) {
    event.preventDefault();
    const [kind, id] = select.dataset.select.split(':');
    selectItem(kind, Number(id), false);
    return;
  }
  const link = event.target.closest('[data-link]');
  if (link) {
    app.cables?.focusLink(link.dataset.link);
    return;
  }
  const cable = event.target.closest('[data-cable]');
  if (cable) {
    app.cables?.focusCable(Number(cable.dataset.cable));
    return;
  }
  const action = event.target.closest('[data-action]');
  if (!action) return;
  if (action.dataset.action === 'focus') viewer.focusSelection();
  if (action.dataset.action === 'move-rack') {
    const id = Number(action.dataset.id);
    app.editor.enter();
    app.editor.select(id);
  }
  if (action.dataset.action === 'edit-tray') {
    const id = Number(action.dataset.id);
    app.trayEditor.enter();
    app.trayEditor.selectedId = id;
    app.trayEditor.refresh();
  }
});

// ---------------------------------------------------------------------------------------------
// Placement editor
// ---------------------------------------------------------------------------------------------

class Editor {
  constructor(viewer, reload) {
    this.viewer = viewer;
    this.reload = reload;          // () => Promise<scene>, fetches the saved state again
    this.active = false;
    this.selectedId = null;
    this.history = [];
    this.dirty = false;
    this.collisions = new Set();

    this.editButton = $('room3d-edit');
    this.tools = $('room3d-edit-tools');
    this.snapSelect = $('room3d-snap');
    this.undoButton = $('room3d-undo');
    this.saveButton = $('room3d-save');
    this.pool = $('room3d-pool');
    this.poolList = $('room3d-pool-list');

    this.editButton.addEventListener('click', () => this.enter());
    $('room3d-cancel').addEventListener('click', () => this.cancel());
    this.undoButton.addEventListener('click', () => this.undo());
    this.saveButton.addEventListener('click', () => this.save());
    document.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('beforeunload', (e) => { if (this.active && this.dirty) e.preventDefault(); });
  }

  get data() { return this.viewer.data; }
  get room() { return this.data.room; }
  get step() {
    const value = this.snapSelect.value;
    return value === 'tile' ? this.room.tile_size : Number(value);
  }
  get selected() { return this.data.racks.find((rack) => rack.id === this.selectedId) || null; }

  enter() {
    if (this.active) return;
    this.active = true;
    setMode('layout');
    this.history = [];
    this.dirty = false;
    this.tools.classList.replace('d-none', 'd-flex');
    $('room3d-help-text').textContent = t('Drag a rack to move it · R rotate · Arrows nudge · Del remove · Ctrl+Z undo');
    $('room3d-help').classList.remove('d-none');

    const viewer = this.viewer;
    viewer.select(null);
    viewer.onPick = (userData) => this.select(userData ? userData.rack.id : null);
    viewer.onDragStart = (rack) => { this.select(rack.id); this.beforeDrag = this.snapshot(); return true; };
    viewer.onDrag = (rack, x, y) => {
      settle(rack, x, y, this.room, this.step);
      viewer.syncRack(rack);
      this.refresh(false);
    };
    viewer.onDragEnd = (rack, moved) => { if (moved) this.commit(this.beforeDrag); };
    viewer.afterBuild = () => this.refresh();
    viewer.setView('top');
    this.refresh();
    this.message('');
  }

  leave() {
    this.active = false;
    setMode(null);
    this.selectedId = null;
    this.tools.classList.replace('d-flex', 'd-none');
    this.pool.classList.add('d-none');
    $('room3d-help').classList.add('d-none');
    infoEl.classList.add('d-none');
    const viewer = this.viewer;
    viewer.onPick = viewer.onDragStart = viewer.onDrag = viewer.onDragEnd = viewer.afterBuild = null;
    viewer.markRacks(null, new Set());
    app.guides?.hide();
    describe(this.data);
  }

  // --- state ---------------------------------------------------------------------------------

  snapshot() {
    return JSON.stringify({ racks: this.data.racks, unplaced: this.data.unplaced });
  }

  // Record `before` (a snapshot taken before the change) in the history
  commit(before) {
    this.history.push(before);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.dirty = true;
    this.refresh();
  }

  undo() {
    const before = this.history.pop();
    if (!before) return;
    const state = JSON.parse(before);
    this.data.racks = state.racks;
    this.data.unplaced = state.unplaced;
    this.dirty = this.history.length > 0;
    if (!this.selected) this.selectedId = null;
    this.viewer.build(this.data, false);
  }

  findCollisions() {
    const found = new Set();
    const boxes = this.data.racks.map((rack) => [rack.id, footprint(rack)]);
    const hidden = (this.data.hidden || []).map((item) => item.footprint);
    boxes.forEach(([id, box], index) => {
      for (const [otherId, otherBox] of boxes.slice(index + 1)) {
        if (overlap(box, otherBox)) { found.add(id); found.add(otherId); }
      }
      if (hidden.some((other) => overlap(box, other))) found.add(id);
    });
    return found;
  }

  // Bring toolbar, panels and colours in line with the state
  refresh(panels = true) {
    this.collisions = this.findCollisions();
    this.viewer.markRacks(this.selectedId, this.collisions);
    app.guides?.show(this.selected);
    this.undoButton.disabled = !this.history.length;
    this.saveButton.disabled = !this.dirty || this.collisions.size > 0;
    if (this.collisions.size) {
      this.message(t('{n} racks overlap', { n: this.collisions.size }), true);
    } else if (this.failed) {
      // keep the error of the last save on screen until the next change
    } else {
      this.message(this.dirty ? t('Unsaved changes') : '');
    }
    if (panels) {
      this.renderPool();
      this.renderPanel();
    } else {
      this.updatePanelValues();
    }
  }

  message(text, error = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('text-danger', error);
    statusEl.classList.toggle('text-secondary', !error);
  }

  // --- actions -------------------------------------------------------------------------------

  select(id) {
    this.selectedId = id;
    this.refresh();
  }

  change(action) {
    const before = this.snapshot();
    this.failed = false;
    action();
    this.commit(before);
  }

  moveTo(rack, x, y, step) {
    this.change(() => {
      settle(rack, x, y, this.room, step);
      this.viewer.syncRack(rack);
    });
  }

  rotate(rack) {
    this.change(() => {
      rack.rotation = (rack.rotation + 90) % 360;
      settle(rack, rack.x, rack.y, this.room, 0);
    });
    this.viewer.build(this.data, false);
  }

  remove(rack) {
    this.change(() => {
      this.data.racks = this.data.racks.filter((other) => other !== rack);
      delete rack.x; delete rack.y; delete rack.rotation;
      this.data.unplaced.push(rack);
      this.data.unplaced.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      this.selectedId = null;
    });
    this.viewer.build(this.data, false);
  }

  // Put a rack of the pool on the floor: first free spot on the grid, starting from the origin
  place(rack) {
    this.change(() => {
      this.data.unplaced = this.data.unplaced.filter((other) => other !== rack);
      rack.rotation = 0;
      rack.cable_side = rack.cable_side || 'right';
      rack.cable_face = rack.cable_face || 'front';
      const others = this.data.racks.map(footprint).concat((this.data.hidden || []).map((item) => item.footprint));
      const step = this.room.tile_size;
      let done = false;
      for (let y = rack.depth / 2; !done && y + rack.depth / 2 <= this.room.depth; y += step) {
        for (let x = rack.width / 2; x + rack.width / 2 <= this.room.width; x += step) {
          rack.x = Math.round(x); rack.y = Math.round(y);
          const box = footprint(rack);
          if (!others.some((other) => overlap(box, other))) { done = true; break; }
        }
      }
      if (!done) settle(rack, this.room.width / 2, this.room.depth / 2, this.room, step);
      this.data.racks.push(rack);
      this.selectedId = rack.id;
    });
    this.viewer.build(this.data, false);
  }

  onKey(event) {
    if (!this.active || event.target.closest?.('input, select, textarea, [contenteditable]')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      this.undo();
      return;
    }
    const rack = this.selected;
    if (event.key === 'Escape') { this.select(null); return; }
    if (!rack || event.ctrlKey || event.metaKey || event.altKey) return;
    const nudge = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (nudge) {
      event.preventDefault();
      const distance = event.shiftKey ? 10 : (this.step || 10);
      this.moveTo(rack, rack.x + nudge[0] * distance, rack.y + nudge[1] * distance, 0);
    } else if (event.key.toLowerCase() === 'r') {
      this.rotate(rack);
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      this.remove(rack);
    }
  }

  // --- panels --------------------------------------------------------------------------------

  renderPool() {
    const racks = this.data.unplaced;
    this.pool.classList.toggle('d-none', !racks.length);
    this.poolList.innerHTML = racks.map((rack) => (
      `<a class="list-group-item list-group-item-action" data-rack="${rack.id}" title="${t('Place in the room')}">`
      + `<i class="mdi mdi-plus"></i> ${escapeHtml(rack.name)}`
      + ` <span class="text-secondary small">${Math.round(rack.width)}×${Math.round(rack.depth)}</span></a>`
    )).join('');
    this.poolList.querySelectorAll('[data-rack]').forEach((item) => {
      item.addEventListener('click', () => {
        const rack = this.data.unplaced.find((other) => other.id === Number(item.dataset.rack));
        if (rack) this.place(rack);
      });
    });
  }

  renderPanel() {
    const rack = this.selected;
    if (!rack) { infoEl.classList.add('d-none'); return; }
    infoTitle.textContent = rack.name;
    const [w, d] = footprintSize(rack);
    infoBody.innerHTML = `
      <div class="row g-2 mb-2">
        <div class="col-6"><label class="form-label mb-1">X (mm)</label>
          <input type="number" class="form-control form-control-sm" id="room3d-x" min="0" step="1"></div>
        <div class="col-6"><label class="form-label mb-1">Y (mm)</label>
          <input type="number" class="form-control form-control-sm" id="room3d-y" min="0" step="1"></div>
      </div>
      <div class="text-secondary small mb-2">
        ${t('Footprint')} ${Math.round(w)} × ${Math.round(d)} mm · ${t('front at')} <span id="room3d-rot"></span>°
      </div>
      <label class="form-label mb-1">${t('Cables leave from')}</label>
      <div class="row g-2 mb-2">
        <div class="col-6"><select class="form-select form-select-sm" id="room3d-cable-face">
          <option value="front">${t('Front')}</option><option value="rear">${t('Rear')}</option></select></div>
        <div class="col-6"><select class="form-select form-select-sm" id="room3d-cable-side">
          <option value="right">${t('Right side')}</option><option value="left">${t('Left side')}</option></select></div>
      </div>
      <div class="d-flex gap-2">
        <button type="button" class="btn btn-sm" id="room3d-rotate"><i class="mdi mdi-rotate-right"></i> ${t('Rotate')}</button>
        <button type="button" class="btn btn-sm btn-outline-danger" id="room3d-remove">
          <i class="mdi mdi-close"></i> ${t('Take off the plan')}</button>
      </div>`;
    infoEl.classList.remove('d-none');
    this.updatePanelValues();
    const apply = () => {
      const x = Number($('room3d-x').value), y = Number($('room3d-y').value);
      if (Number.isFinite(x) && Number.isFinite(y) && (x !== rack.x || y !== rack.y)) this.moveTo(rack, x, y, 0);
    };
    $('room3d-x').addEventListener('change', apply);
    $('room3d-y').addEventListener('change', apply);
    for (const [id, field] of [['room3d-cable-face', 'cable_face'], ['room3d-cable-side', 'cable_side']]) {
      $(id).value = rack[field];
      $(id).addEventListener('change', () => {
        this.change(() => { rack[field] = $(id).value; });
        // The marker of the cable corner moves
        this.viewer.build(this.data, false);
      });
    }
    $('room3d-rotate').addEventListener('click', () => this.rotate(rack));
    $('room3d-remove').addEventListener('click', () => this.remove(rack));
  }

  updatePanelValues() {
    const rack = this.selected;
    const x = $('room3d-x');
    if (!rack || !x) return;
    if (document.activeElement !== x) x.value = rack.x;
    if (document.activeElement !== $('room3d-y')) $('room3d-y').value = rack.y;
    $('room3d-rot').textContent = rack.rotation;
  }

  // --- server --------------------------------------------------------------------------------

  async save() {
    this.saveButton.disabled = true;
    this.message(t('Saving…'));
    let response, body;
    try {
      response = await fetch(host.dataset.layoutUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': host.dataset.csrfToken },
        body: JSON.stringify({
          placements: this.data.racks.map(({ id, x, y, rotation, cable_side, cable_face }) => (
            { rack: id, x, y, rotation, cable_side, cable_face }
          )),
        }),
      });
      body = await response.json();
    } catch (error) {
      this.failed = true;
      this.message(`${t('Save failed')}: ${error.message}`, true);
      this.saveButton.disabled = false;
      return;
    }
    if (!response.ok) {
      this.failed = true;
      this.message((body.errors || []).map((e) => e.message).join(' · ') || `${t('Save failed')} (${response.status})`, true);
      this.saveButton.disabled = false;
      return;
    }
    this.failed = false;
    this.viewer.build(body.scene, false);
    this.leave();
    statusEl.textContent = t('Saved: {created} placed, {updated} moved, {deleted} removed', body);
    // Racks moved: the cables have new routes
    if (this.onSaved) this.onSaved();
  }

  async cancel() {
    if (this.dirty && !window.confirm(t('Discard the changes made to the layout?'))) return;
    this.failed = false;
    if (this.dirty) this.viewer.build(await this.reload(), false);
    this.dirty = false;
    this.leave();
  }
}

// ---------------------------------------------------------------------------------------------
// Tables under the view: cables, trays, order list, racks not placed
// ---------------------------------------------------------------------------------------------

// Singular or plural of a text with {n}, in the language of the page
const PLURALS = new Intl.PluralRules(LANG);

function tn(n, one, other, values = {}) {
  return t(PLURALS.select(n) === 'one' ? one : other, { ...values, n: fmt(n) });
}

function switchTab(name) {
  for (const button of document.querySelectorAll('[data-room3d-tab]')) {
    const active = button.dataset.room3dTab === name;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  }
  for (const pane of document.querySelectorAll('.room3d-tab')) pane.hidden = pane.id !== `room3d-tab-${name}`;
}

function scrollToTables() {
  document.querySelector('.room3d-tables')?.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'start' });
}

function countBadge(el, n) {
  el.textContent = n ? fmt(n) : '';
  el.classList.toggle('d-none', !n);
}

// Sort keys of the columns of the cable table
const CABLE_SORTS = {
  state: (cable) => cableState(cable).rank,
  label: (cable) => cable.id,
  a: (cable) => (cable.a?.name || '').toLowerCase(),
  b: (cable) => (cable.b?.name || '').toLowerCase(),
  route: (cable) => cable.route_length ?? Infinity,
  length: (cable) => cable.length ?? Infinity,
  standard: (cable) => cable.standard ?? Infinity,
  current: (cable) => cable.current ?? Infinity,
};

class CablePanel {
  constructor(viewer) {
    this.viewer = viewer;
    this.body = $('room3d-cables');
    this.status = $('room3d-cable-status');
    this.cables = [];
    this.loaded = false;
    this.synced = new Set();   // cables whose length in NetBox is the computed one
    this.trays = [];
    this.order = [];
    this.links = [];
    this.selectedLink = null;
    this.search = '';
    this.show = 'all';         // all, problems or unsynced
    this.sort = { key: null, dir: 1 };

    $('room3d-order-csv').addEventListener('click', () => this.exportOrder());
    $('room3d-lengths-fill')?.addEventListener('click', () => this.write('all', false));
    $('room3d-lengths-all')?.addEventListener('click', () => {
      if (window.confirm(t('Replace the length of every routed cable of this room by the computed one?'))) {
        this.write('all', true);
      }
    });
    $('room3d-cable-search').addEventListener('input', (event) => {
      this.search = event.target.value.trim().toLowerCase();
      this.render();
    });
    for (const input of document.querySelectorAll('input[name="room3d-cable-show"]')) {
      input.addEventListener('change', () => { if (input.checked) this.setShow(input.value); });
    }
    for (const th of document.querySelectorAll('#room3d-tab-cables th[data-sort]')) {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        this.sort = { key, dir: this.sort.key === key ? -this.sort.dir : 1 };
        this.render();
      });
    }
    // The cable under the pointer in the table is shown in the view
    this.body.addEventListener('mouseover', (event) => {
      const row = event.target.closest('tr[data-cable]');
      this.viewer.hoverCable(row ? Number(row.dataset.cable) : null);
    });
    this.body.addEventListener('mouseleave', () => this.viewer.hoverCable(null));
    this.body.addEventListener('click', (event) => {
      if (event.target.closest('a')) return;
      const write = event.target.closest('[data-write]');
      if (write) {
        this.write([Number(write.dataset.write)], true);
        return;
      }
      const row = event.target.closest('tr[data-cable]');
      if (!row) return;
      const id = Number(row.dataset.cable);
      this.selectCable(this.viewer.selectedCable === id ? null : id);
    });
    const linkRows = $('room3d-links');
    linkRows.addEventListener('click', (event) => {
      if (event.target.closest('a')) return;
      const row = event.target.closest('tr[data-link]');
      if (row) this.selectLink(this.selectedLink === row.dataset.link ? null : row.dataset.link);
    });
    linkRows.addEventListener('mouseover', (event) => {
      const row = event.target.closest('tr[data-link]');
      const link = row && this.links.find((item) => item.id === row.dataset.link);
      this.viewer.hoverLink(link ? link.cable_ids : null);
    });
    linkRows.addEventListener('mouseleave', () => this.viewer.hoverLink(null));
    $('room3d-trays').addEventListener('click', (event) => {
      if (event.target.closest('a')) return;
      const row = event.target.closest('tr[data-tray]');
      if (row) selectItem('tray', Number(row.dataset.tray));
    });
  }

  async load() {
    const response = await fetch(host.dataset.cablesUrl, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const report = await response.json();
    this.pending = Boolean(report.pending);
    this.set(report);
    // The server is still computing lengths in the background: look again shortly
    clearTimeout(this.pendingTimer);
    if (this.pending) {
      this.pendingTimer = setTimeout(() => this.load().catch(() => {}), 2000);
    }
  }

  // What the cables would become with trays that are not saved yet
  async preview(trays) {
    const response = await fetch(host.dataset.previewUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRFToken': host.dataset.csrfToken },
      body: JSON.stringify({ trays }),
    });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return response.json();
  }

  // Cables of what is selected in the view: a rack or a device (an end is there), or a tray (it carries them)
  setFilter(userData) {
    this.filter = userData && ['rack', 'device', 'tray'].includes(userData.kind)
      ? { kind: userData.kind, id: userData.data.id, name: userData.data.name }
      : null;
    this.viewer.setCableFilter(this.filterIds(this.cables));
    this.render();
    this.renderTrays();
  }

  matches(cable) {
    const filter = this.filter;
    if (!filter) return true;
    if (filter.kind === 'tray') return cable.trays.includes(filter.id);
    const key = filter.kind === 'rack' ? 'rack_id' : 'device';
    return [cable.a, cable.b].some((end) => end && end[key] === filter.id);
  }

  filterIds(cables) {
    return this.filter ? new Set(cables.filter((cable) => this.matches(cable)).map((cable) => cable.id)) : null;
  }

  showMatch(cable) {
    if (this.show === 'all') return true;
    return cableState(cable).key === (this.show === 'problems' ? 'problem' : 'unsynced');
  }

  searchMatch(cable) {
    if (!this.search) return true;
    const text = [cable.label, cable.type, cable.a?.name, cable.a?.rack, cable.b?.name, cable.b?.rack]
      .filter(Boolean).join(' ').toLowerCase();
    return this.search.split(/\s+/).every((word) => text.includes(word));
  }

  setShow(value) {
    this.show = value;
    const input = document.querySelector(`input[name="room3d-cable-show"][value="${value}"]`);
    if (input) input.checked = true;
    this.render();
  }

  // `report` is what the server computed: {cables, trays, order}. `saved` is false for a preview.
  set(report, saved = true) {
    if (saved) {
      this.synced = new Set(report.cables
        .filter((cable) => cable.status === 'ok' && sameLength(cable.current, cable.length))
        .map((cable) => cable.id));
    }
    this.preview_shown = !saved;
    this.loaded = true;
    this.cables = report.cables;
    this.trays = report.trays;
    this.order = report.order;
    this.links = report.links || [];
    const kept = this.links.find((link) => link.id === this.selectedLink);
    this.selectedLink = kept ? kept.id : null;
    this.viewer.linkCables = kept ? new Set(kept.cable_ids) : null;
    this.viewer.cableFilter = this.filterIds(report.cables);
    this.viewer.setCables(report.cables);
    this.viewer.setTrayReport(report.trays);
    this.render();
    this.renderTrays();
    this.renderOrder();
    this.renderLinks();
    app.overview?.render();
    this.viewer.refreshDetails();
  }

  selectCable(id) {
    this.viewer.selectCable(id);
    this.render();
  }

  // From the side panel: the cable, selected, in view in the table
  focusCable(id) {
    switchTab('cables');
    const cable = this.cables.find((item) => item.id === id);
    if (cable && !(this.searchMatch(cable) && this.showMatch(cable))) {
      this.search = '';
      $('room3d-cable-search').value = '';
      this.setShow('all');
    }
    this.selectCable(id);
    this.body.querySelector(`tr[data-cable="${id}"]`)
      ?.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'nearest' });
  }

  selectLink(id) {
    this.selectedLink = id;
    const link = this.links.find((item) => item.id === id);
    this.viewer.selectLink(link ? link.cable_ids : null);
    this.renderLinks();
  }

  // From the side panel: the link, selected, in view in its table
  focusLink(id) {
    switchTab('links');
    this.selectLink(id);
    $('room3d-links').querySelector(`tr[data-link="${id}"]`)
      ?.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'nearest' });
  }

  renderLinks() {
    const links = this.links;
    $('room3d-link-count').textContent = fmt(links.length);
    const problems = links.filter((link) => linkState(link).key === 'problem').length;
    const status = $('room3d-link-status');
    status.textContent = problems ? tn(problems, '{n} link needs attention', '{n} links need attention') : '';
    status.classList.toggle('text-danger', problems > 0);
    const end = (side) => (side
      ? `<a href="${escapeHtml(side.url)}">${escapeHtml(side.device_name)}</a> `
        + `<span class="text-secondary">${escapeHtml(side.port)}${side.rack ? ` (${escapeHtml(side.rack)})` : ''}</span>`
      : `<span class="text-secondary">${t('nothing at the end')}</span>`);
    $('room3d-links').innerHTML = links.map((link) => {
      const state = linkState(link);
      const length = link.length !== null ? metres(link.length) : `≥ ${metres(link.partial_length)}`;
      const limit = link.max_length ? ` <span class="text-secondary">/ ${fmt(link.max_length)} m</span>` : '';
      const loss = link.loss !== null
        ? `${fmt(link.loss, 2)} dB${link.max_loss ? ` <span class="text-secondary">/ ${fmt(link.max_loss, 1)}</span>` : ''}`
        : '<span class="text-secondary">—</span>';
      const cables = link.cables.map((cable) => (
        `${escapeHtml(cable.label)}${cable.length !== null ? ` <span class="text-secondary">${metres(cable.length)}</span>` : ''}`
      )).join(' · ');
      return `<tr data-link="${escapeHtml(link.id)}" class="${link.id === this.selectedLink ? 'room3d-selected' : ''}">`
        + `<td><i class="mdi ${state.icon} ${state.cls}" title="${escapeHtml(state.text)}"></i></td>`
        + `<td>${end(link.a)}</td><td>${end(link.b)}</td>`
        + `<td class="small">${cables}</td>`
        + `<td>${link.panels.map(escapeHtml).join(', ') || '—'}${link.passes ? ` <span class="text-secondary">(${fmt(link.passes)})</span>` : ''}</td>`
        + `<td class="text-end text-nowrap ${link.too_long ? 'text-danger fw-bold' : ''}">${length}${limit}</td>`
        + `<td class="text-end text-nowrap ${link.over_loss ? 'text-danger fw-bold' : ''}">${loss}</td></tr>`;
    }).join('') || `<tr><td colspan="7" class="text-secondary">${t('No link goes through a patch panel in this room.')}</td></tr>`;
  }

  renderTrays() {
    $('room3d-tray-count').textContent = fmt(this.trays.length);
    const selected = this.viewer.selectedKey?.kind === 'tray' ? this.viewer.selectedKey.id : null;
    $('room3d-trays').innerHTML = this.trays.map((tray) => {
      const share = Math.min(100, 100 * tray.fill / tray.max_fill);
      const colour = tray.over ? 'bg-danger' : tray.fill >= tray.max_fill * 0.75 ? 'bg-warning' : 'bg-success';
      return `<tr data-tray="${tray.id}" class="${tray.id === selected ? 'room3d-selected' : ''}">`
        + `<td><a href="${escapeHtml(tray.url)}">${escapeHtml(tray.name)}</a></td>`
        + `<td>${escapeHtml(tray.category_label)}</td>`
        + `<td class="text-end">${fmt(tray.elevation)} mm</td>`
        + `<td class="text-end">${fmt(tray.width)} × ${fmt(tray.depth)} mm</td>`
        + `<td class="text-end">${fmtMm(tray.length)}</td>`
        + `<td class="text-end">${fmt(tray.cables)}</td>`
        + `<td><div class="d-flex align-items-center gap-2">`
        + `<div class="progress flex-fill" title="${escapeHtml(t('{n} % allowed', { n: fmt(tray.max_fill) }))}">`
        + `<div class="progress-bar ${colour}" style="width: ${share.toFixed(1)}%"></div></div>`
        + `<span class="${tray.over ? 'text-danger fw-bold' : ''}" style="min-width: 4em; text-align: right">`
        + `${fmt(tray.fill, 1)} %</span></div></td></tr>`;
    }).join('') || `<tr><td colspan="7" class="text-secondary">${t('No cable tray in this room yet.')}</td></tr>`;
    const over = this.trays.filter((tray) => tray.over).length;
    const status = $('room3d-tray-status');
    status.textContent = over ? tn(over, '{n} tray over the limit', '{n} trays over the limit') : '';
    status.classList.toggle('text-danger', over > 0);
  }

  renderOrder() {
    const cables = this.order.reduce((sum, line) => sum + line.count, 0);
    const total = this.order.reduce((sum, line) => sum + line.total, 0);
    $('room3d-order-count').textContent = fmt(cables);
    $('room3d-order-summary').textContent = cables
      ? tn(cables, '{n} cable, {total} m in all', '{n} cables, {total} m in all', { total: fmt(total, 1) })
      : '';
    $('room3d-order').innerHTML = this.order.map((line) => (
      `<tr><td>${line.type ? escapeHtml(line.type) : `<span class="text-secondary">${t('Unspecified')}</span>`}</td>`
      + `<td class="text-end">${metres(line.length)}${line.custom ? ` <span class="badge bg-warning-lt" title="${t('Longer than every standard length')}">${t('custom')}</span>` : ''}</td>`
      + `<td class="text-end">${fmt(line.count)}</td>`
      + `<td class="text-end">${metres(line.total)}</td></tr>`
    )).join('') || `<tr><td colspan="4" class="text-secondary">${t('Nothing to order.')}</td></tr>`;
    $('room3d-order-csv').disabled = !this.order.length;
  }

  exportOrder() {
    const quote = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const lines = [[t('Type'), t('Length (m)'), t('Quantity'), t('Total (m)'), t('Custom length')].map(quote).join(',')]
      .concat(this.order.map((line) => (
        [line.type || '', line.length, line.count, line.total, line.custom ? t('yes') : t('no')].map(quote).join(',')
      )));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `cables-${this.viewer.data.room.name.replace(/[^\w-]+/g, '_')}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  render() {
    const canWrite = Boolean($('room3d-lengths-fill'));
    const inSelection = this.cables.filter((cable) => this.matches(cable));
    countBadge($('room3d-problem-count'), inSelection.filter((cable) => cableState(cable).key === 'problem').length);
    countBadge($('room3d-unsynced-count'), inSelection.filter((cable) => cableState(cable).key === 'unsynced').length);

    const shown = inSelection.filter((cable) => this.showMatch(cable) && this.searchMatch(cable));
    if (this.sort.key) {
      const key = CABLE_SORTS[this.sort.key];
      shown.sort((x, y) => {
        const a = key(x), b = key(y);
        return (a < b ? -1 : a > b ? 1 : 0) * this.sort.dir;
      });
    }
    for (const th of document.querySelectorAll('#room3d-tab-cables th[data-sort]')) {
      th.classList.toggle('sorted', th.dataset.sort === this.sort.key);
      th.classList.toggle('desc', th.dataset.sort === this.sort.key && this.sort.dir < 0);
    }
    $('room3d-cable-count').textContent = shown.length === this.cables.length
      ? fmt(this.cables.length) : `${fmt(shown.length)} / ${fmt(this.cables.length)}`;

    const what = { rack: t('from rack'), device: t('from device'), tray: t('through tray') };
    $('room3d-cable-filter').innerHTML = this.filter
      ? `<span class="badge bg-primary-lt">${what[this.filter.kind]} <strong>${escapeHtml(this.filter.name)}</strong>`
        + ` <a href="#" id="room3d-cable-filter-clear" class="ms-1" title="${t('show all')}"><i class="mdi mdi-close"></i></a></span>`
      : '';
    $('room3d-cable-filter-clear')?.addEventListener('click', (event) => {
      event.preventDefault();
      this.viewer.select(null);
    });

    const end = (side) => side
      ? `<a href="${escapeHtml(side.url)}">${escapeHtml(side.name)}</a>`
        + (side.rack ? ` <span class="text-secondary">(${escapeHtml(side.rack)})</span>` : '')
      : '<span class="text-secondary">—</span>';

    this.body.innerHTML = shown.map((cable) => {
      const ok = cable.status === 'ok';
      const state = cableState(cable);
      const current = cable.current === null || cable.current === undefined
        ? '<span class="text-secondary">—</span>'
        : `<span class="${cable.short ? 'text-danger fw-bold' : ''}" title="${cable.short ? t('Shorter than the route') : ''}">`
          + `${metres(cable.current)}</span>`;
      const action = ok && canWrite && !sameLength(cable.current, cable.length)
        ? `<button type="button" class="btn btn-sm btn-ghost-primary py-0" data-write="${cable.id}">${t('Apply')}</button>`
        : '';
      return `<tr data-cable="${cable.id}" class="${cable.id === this.viewer.selectedCable ? 'room3d-selected' : ''}">`
        + `<td><i class="mdi ${state.icon} ${state.cls}" title="${escapeHtml(state.text)}"></i></td>`
        + `<td class="text-nowrap"><a href="${escapeHtml(cable.url)}">${escapeHtml(cable.label)}</a>`
        + (cable.type ? ` <span class="text-secondary">${escapeHtml(cable.type)}</span>` : '')
        + (cable.category === 'power' ? ` <i class="mdi mdi-flash text-warning" title="${t('Power cable')}"></i>` : '') + '</td>'
        + `<td>${end(cable.a)}</td><td>${end(cable.b)}</td>`
        + (ok
          ? `<td class="text-end">${fmtMm(cable.route_length)}</td>`
            + `<td class="text-end fw-bold ${cable.too_long ? 'text-danger' : ''}" title="${cable.too_long ? escapeHtml(state.text) : ''}">`
            + `${metres(cable.length)}${cable.too_long ? ' <i class="mdi mdi-alert"></i>' : ''}</td>`
            + `<td class="text-end">${metres(cable.standard)}</td>`
          : `<td colspan="3" class="text-end ${cable.status === 'no_route' ? 'text-danger' : 'text-secondary'}">${escapeHtml(CABLE_STATUS[cable.status] || cable.status)}</td>`)
        + `<td class="text-end">${current}</td><td class="text-end">${action}</td></tr>`;
    }).join('') || `<tr><td colspan="9" class="text-secondary">${
      this.search || this.show !== 'all' ? t('No cable matches.')
        : this.filter ? t('No cable for this selection.') : t('No cable ends in the racks of this room.')}</td></tr>`;

    const routed = inSelection.filter((cable) => cable.status === 'ok');
    const total = routed.reduce((sum, cable) => sum + cable.length, 0);
    this.status.textContent = routed.length
      ? tn(routed.length, '{n} cable routed, {total} m to order', '{n} cables routed, {total} m to order', { total: fmt(total, 1) })
      : '';
    if (this.preview_shown) this.status.textContent = `${t('Preview, not saved')} · ${this.status.textContent}`;
    else if (this.pending) this.status.textContent = `${t('Lengths being updated…')} · ${this.status.textContent}`;
  }

  async write(cables, overwrite) {
    this.status.textContent = t('Writing…');
    try {
      const response = await fetch(host.dataset.lengthsUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': host.dataset.csrfToken },
        body: JSON.stringify({ cables, overwrite }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error((body.errors || []).map((e) => e.message).join(' · ') || response.status);
      this.set(body);
      this.status.textContent = `${tn(body.written, '{n} length written', '{n} lengths written')} · ${this.status.textContent}`;
    } catch (error) {
      this.status.textContent = `${t('Failed')}: ${error.message}`;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Side panel, nothing selected: figures of the room, what needs attention, legend
// ---------------------------------------------------------------------------------------------

class Overview {
  constructor(el) {
    this.el = el;
    el.addEventListener('click', (event) => {
      const issue = event.target.closest('[data-issue]');
      if (issue) this.open(issue.dataset.issue);
    });
  }

  open(issue) {
    const [what, value] = issue.split(':');
    if (what === 'cables') {
      switchTab('cables');
      app.cables.setShow(value);
      scrollToTables();
    } else if (what === 'tab') {
      switchTab(value);
      scrollToTables();
    } else {
      selectItem(what, Number(value));
    }
  }

  render() {
    const viewer = app.viewer;
    const data = viewer?.data;
    if (!data) return;
    const sum = (items, fn) => items.reduce((total, item) => total + fn(item), 0);
    const racks = data.racks, unplaced = data.unplaced || [];
    const totalU = sum(racks, (rack) => rack.u_height), usedU = sum(racks, (rack) => rack.used_u);
    const occupancy = totalU ? Math.round(100 * usedU / totalU) : 0;
    const panel = app.cables;
    const loaded = Boolean(panel?.loaded);
    const cables = panel?.cables || [];
    const routed = cables.filter((cable) => cable.status === 'ok');
    const trays = panel?.trays || [];
    const fullest = trays.reduce((most, tray) => Math.max(most, tray.fill), 0);

    const kpi = (icon, value, label, sub = '') => (
      `<div class="room3d-kpi"><div class="room3d-kpi-icon"><i class="mdi ${icon}"></i></div><div>`
      + `<div class="room3d-kpi-value">${value}</div>`
      + `<div class="room3d-kpi-label">${escapeHtml(label)}${sub ? `<br>${escapeHtml(sub)}` : ''}</div></div></div>`
    );
    const kpis = [
      kpi('mdi-server', fmt(racks.length), tn(racks.length, 'rack placed', 'racks placed'),
          unplaced.length ? tn(unplaced.length, '{n} rack still to place', '{n} racks still to place') : ''),
      kpi('mdi-gauge', `${fmt(occupancy)} %`, t('of the rack units used'), `${fmt(usedU)} / ${fmt(totalU)} U`),
      kpi('mdi-chip', fmt(sum(racks, (rack) => rack.devices.length)), t('devices in the racks')),
      kpi('mdi-cable-data', loaded ? `${fmt(routed.length)} / ${fmt(cables.length)}` : '…', t('cables routed')),
      kpi('mdi-ruler', loaded ? `${fmt(sum(routed, (cable) => cable.length), 1)} m` : '…', t('of cable to order')),
      kpi('mdi-tray', fmt((data.trays || []).length), tn((data.trays || []).length, 'tray', 'trays'),
          loaded && trays.length ? t('fullest at {n} %', { n: fmt(fullest) }) : ''),
    ];

    this.el.innerHTML = `<h3 class="room3d-section-title">${escapeHtml(data.room.name)}</h3>`
      + `<div class="room3d-kpis">${kpis.join('')}</div>`
      + `<div class="room3d-subtitle">${t('Needs attention')}</div>${this.issues(loaded, cables, trays, racks, unplaced)}`
      // The legend and the hint are about the 3D view
      + (app.viewer?.flat ? '' : `<div class="room3d-subtitle">${t('Legend')}</div>${this.legend()}`
        + `<div class="text-secondary small mt-3"><i class="mdi mdi-gesture-tap"></i> `
        + `${t('Click a rack, a device or a tray to see its details; double click to centre on it.')}</div>`);
  }

  issues(loaded, cables, trays, racks, unplaced) {
    const issues = [];
    if (loaded) {
      const count = (fn) => cables.filter(fn).length;
      const noRoute = count((cable) => cable.status === 'no_route');
      const tooLong = count((cable) => cable.status === 'ok' && cable.too_long);
      const short = count((cable) => cable.status === 'ok' && cable.short && !cable.too_long);
      const unsynced = count((cable) => cableState(cable).key === 'unsynced');
      const outside = count((cable) => cable.status === 'outside');
      if (noRoute) {
        issues.push(['danger', 'mdi-transit-connection-variant',
                     tn(noRoute, '{n} cable has no route through the trays', '{n} cables have no route through the trays'),
                     'cables:problems']);
      }
      if (tooLong) {
        issues.push(['danger', 'mdi-alert',
                     tn(tooLong, '{n} cable is longer than its type allows', '{n} cables are longer than their type allows'),
                     'cables:problems']);
      }
      if (short) {
        issues.push(['danger', 'mdi-alert',
                     tn(short, '{n} cable is shorter in NetBox than its route', '{n} cables are shorter in NetBox than their route'),
                     'cables:problems']);
      }
      for (const tray of trays.filter((item) => item.over)) {
        issues.push(['danger', 'mdi-tray-full',
                     t('Tray {name} is {fill} % full, over {max} %', { name: tray.name, fill: fmt(tray.fill, 1), max: fmt(tray.max_fill) }),
                     `tray:${tray.id}`]);
      }
      const badLinks = (app.cables?.links || []).filter((link) => linkState(link).key === 'problem').length;
      if (badLinks) {
        issues.push(['danger', 'mdi-link-variant',
                     tn(badLinks, '{n} end-to-end link needs attention', '{n} end-to-end links need attention'),
                     'tab:links']);
      }
      if (unsynced) {
        issues.push(['warning', 'mdi-sync',
                     tn(unsynced, '{n} cable length to write in NetBox', '{n} cable lengths to write in NetBox'),
                     'cables:unsynced']);
      }
      if (outside) {
        issues.push(['info', 'mdi-door-open', tn(outside, '{n} cable leads out of this room', '{n} cables lead out of this room'), null]);
      }
    }
    for (const rack of racks.filter((item) => item.utilization >= 90)) {
      issues.push(['warning', 'mdi-server', t('Rack {name} is {n} % full', { name: rack.name, n: fmt(rack.utilization) }), `rack:${rack.id}`]);
    }
    if (unplaced.length) {
      issues.push(['info', 'mdi-floor-plan',
                   tn(unplaced.length, '{n} rack of the location is not placed', '{n} racks of the location are not placed'),
                   'tab:unplaced']);
    }
    if (!issues.length) {
      return `<div class="room3d-issue room3d-issue-ok"><i class="mdi mdi-check-circle-outline"></i>${t('Nothing to report.')}</div>`;
    }
    return `<div class="room3d-issues">${issues.map(([level, icon, text, action]) => (
      action
        ? `<button type="button" class="room3d-issue room3d-issue-${level}" data-issue="${escapeHtml(action)}"><i class="mdi ${icon}"></i><span class="flex-fill">${escapeHtml(text)}</span><i class="mdi mdi-chevron-right text-secondary"></i></button>`
        : `<div class="room3d-issue room3d-issue-${level}"><i class="mdi ${icon}"></i><span>${escapeHtml(text)}</span></div>`
    )).join('')}</div>`;
  }

  legend() {
    const viewer = app.viewer;
    const { colors, colourMode: mode, data } = viewer;
    const item = (colour, label) => `<div>${swatch(colour)}${escapeHtml(label)}</div>`;
    const line = (colour, label, height = 3) => (
      `<div><span class="room3d-legend-line" style="background:${cssColour(colour)};height:${height}px"></span>${escapeHtml(label)}</div>`
    );
    const rows = [];
    if (mode === 'role') {
      const roles = new Map();
      for (const rack of data.racks) {
        for (const device of rack.devices) roles.set(device.role || t('No role'), device.color || cssColour(colors.device));
      }
      rows.push(`<div class="fw-medium">${t('Devices by role')}</div>`);
      const sorted = [...roles].sort(([a], [b]) => a.localeCompare(b));
      for (const [role, colour] of sorted.slice(0, 12)) rows.push(item(colour, role));
      if (sorted.length > 12) rows.push(`<div class="text-secondary">${tn(sorted.length - 12, '{n} other', '{n} others')}</div>`);
    } else if (mode === 'occupancy') {
      rows.push(`<div class="fw-medium">${t('Racks by occupancy')}</div>`);
      for (const [, colour, label] of OCCUPANCY_BANDS) rows.push(item(colour, label));
    } else {
      const statuses = new Map();
      for (const rack of data.racks) {
        statuses.set(rack.status_label, rack.status_color);
        for (const device of rack.devices) statuses.set(device.status_label, device.status_color);
      }
      rows.push(`<div class="fw-medium">${t('Racks and devices by status')}</div>`);
      for (const [label, colour] of [...statuses].filter(([label]) => label)) rows.push(item(namedColour(colour), label));
    }
    rows.push(`<div class="fw-medium mt-2">${t('Trays')}</div>`);
    rows.push(item(colors.tray, t('Fill well under the limit')));
    rows.push(item(colors.selected, t('Fill close to the limit')));
    rows.push(item(colors.collision, t('Fill over the limit')));
    rows.push(`<div class="fw-medium mt-2">${t('Cables')}</div>`);
    rows.push(line(colors.cable, t('Route of a cable')));
    rows.push(line(colors.cableSelected, t('Selected cable'), 5));
    rows.push(line(colors.cable, t('Corner of a rack where its cables run'), 6));
    rows.push(line(colors.front, t('Front of a rack'), 4));
    return `<div class="room3d-legend">${rows.join('')}</div>`;
  }
}

// ---------------------------------------------------------------------------------------------
// Measuring: two points on the floor, snapped to racks, tray points and walls
// ---------------------------------------------------------------------------------------------

const SNAP_DISTANCE = 120; // mm

class MeasureTool {
  constructor(viewer) {
    this.viewer = viewer;
    this.active = false;
    this.points = [];
    this.cursor = null;
    this.group = null;
    this.button = $('room3d-measure');
    this.button.addEventListener('click', () => this.toggle());
  }

  toggle(on = !this.active) {
    if (on && app.mode) return;
    if (on === this.active) return;
    this.active = on;
    this.button.classList.toggle('active', on);
    const viewer = this.viewer;
    if (on) {
      viewer.tool = this;
      viewer.setHover(null);
      statusEl.textContent = t('Click two points on the floor · Shift keeps the line straight · Esc stops');
    } else {
      if (viewer.tool === this) viewer.tool = null;
      this.points = [];
      this.cursor = null;
      this.draw();
      viewer.canvas.style.cursor = '';
      describe(viewer.data);
    }
  }

  escape() {
    if (this.points.length) {
      this.points = [];
      this.cursor = null;
      this.draw();
    } else {
      this.toggle(false);
    }
  }

  // The viewer's tool interface: the camera still turns on a drag; a click places a point
  down() { return false; }
  move() {}
  up() {}

  hover(event) {
    if (this.points.length < 2) {
      this.cursor = this.snap(event);
      this.draw();
    }
    return 'crosshair';
  }

  click(event) {
    const point = this.snap(event);
    if (!point) return;
    if (this.points.length >= 2) this.points = [];
    this.points.push(point);
    this.cursor = null;
    this.draw();
  }

  snap(event) {
    const data = this.viewer.data;
    const point = this.viewer.floorPoint(event);
    if (!point) return null;
    let [x, y] = point;
    let best = null, nearest = SNAP_DISTANCE;
    const consider = (px, py) => {
      const distance = Math.hypot(px - x, py - y);
      if (distance < nearest) { nearest = distance; best = [px, py]; }
    };
    for (const rack of data.racks) {
      const [x0, y0, x1, y1] = footprint(rack);
      for (const px of [x0, (x0 + x1) / 2, x1]) for (const py of [y0, (y0 + y1) / 2, y1]) consider(px, py);
    }
    for (const tray of data.trays || []) for (const [px, py] of tray.path) consider(px, py);
    if (best) {
      [x, y] = best;
    } else {
      const room = data.room;
      x = Math.round(x / 10) * 10;
      y = Math.round(y / 10) * 10;
      if (Math.abs(x) < SNAP_DISTANCE) x = 0;
      if (Math.abs(x - room.width) < SNAP_DISTANCE) x = room.width;
      if (Math.abs(y) < SNAP_DISTANCE) y = 0;
      if (Math.abs(y - room.depth) < SNAP_DISTANCE) y = room.depth;
    }
    const first = this.points.length === 1 ? this.points[0] : null;
    if (first && event.shiftKey) {
      if (Math.abs(x - first[0]) >= Math.abs(y - first[1])) y = first[1];
      else x = first[0];
    }
    return [Math.round(x), Math.round(y)];
  }

  draw() {
    const viewer = this.viewer;
    if (this.group) viewer.detach(this.group);
    viewer.labels.clear('measure');
    this.group = null;
    if (!this.active) return;
    const colour = viewer.colors.measure;
    const group = new THREE.Group();
    const marks = this.cursor ? [...this.points, this.cursor] : this.points;
    for (const [x, y] of marks) {
      const dot = new THREE.Mesh(
        new THREE.CircleGeometry(0.045, 20),
        new THREE.MeshBasicMaterial({ color: colour, depthTest: false })
      );
      dot.rotation.x = -Math.PI / 2;
      dot.position.set(x * MM, 0.02, y * MM);
      dot.renderOrder = 16;
      group.add(dot);
    }
    if (marks.length >= 2) {
      const [a, b] = marks;
      group.add(makeDimension(a, b, colour, 0.02));
      const dx = b[0] - a[0], dy = b[1] - a[1];
      viewer.labels.add(
        new THREE.Vector3((a[0] + b[0]) / 2 * MM, 0.02, (a[1] + b[1]) / 2 * MM),
        `${fmtMm(Math.hypot(dx, dy))}<small>ΔX ${fmt(Math.abs(dx))} · ΔY ${fmt(Math.abs(dy))} mm</small>`,
        { cls: 'room3d-label-measure', tag: 'measure', centred: true },
      );
    }
    this.group = group;
    viewer.attach(group);
  }
}

// ---------------------------------------------------------------------------------------------
// Placing racks: free space from the selected rack to the walls and its neighbours
// ---------------------------------------------------------------------------------------------

class Guides {
  constructor(viewer) {
    this.viewer = viewer;
    this.group = null;
  }

  show(rack) {
    this.hide();
    if (!rack) return;
    const viewer = this.viewer;
    const data = viewer.data;
    const group = new THREE.Group();
    const hidden = (data.hidden || []).map((item) => item.footprint);
    for (const [a, b] of clearances(rack, data.racks, hidden, data.room)) {
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 1) continue;
      group.add(makeDimension(a, b, viewer.colors.selected));
      viewer.labels.add(new THREE.Vector3((a[0] + b[0]) / 2 * MM, 0.015, (a[1] + b[1]) / 2 * MM), fmtMm(length),
                        { cls: 'room3d-label-dim', tag: 'guides', centred: true });
    }
    this.group = group;
    viewer.attach(group);
  }

  hide() {
    if (this.group) this.viewer.detach(this.group);
    this.group = null;
    this.viewer.labels.clear('guides');
  }
}

// ---------------------------------------------------------------------------------------------
// Tray drawing tool
// ---------------------------------------------------------------------------------------------

class TrayTool {
  constructor(viewer, onCreated) {
    this.viewer = viewer;
    this.onCreated = onCreated;   // () => Promise, called after a tray was saved
    this.active = false;
    this.points = [];
    this.button = $('room3d-draw');
    this.tools = $('room3d-draw-tools');
    this.finishButton = $('room3d-draw-finish');
    this.button.addEventListener('click', () => this.start());
    this.finishButton.addEventListener('click', () => this.finish());
    $('room3d-draw-cancel').addEventListener('click', () => this.stop());
    document.addEventListener('keydown', (e) => this.onKey(e));
  }

  // Snap to 100 mm, keep inside the room, and stay square with the previous point unless Alt is held
  snap([x, y], event) {
    const room = this.viewer.data.room;
    let px = Math.min(Math.max(Math.round(x / 100) * 100, 0), room.width);
    let py = Math.min(Math.max(Math.round(y / 100) * 100, 0), room.depth);
    const last = this.points[this.points.length - 1];
    if (last && !event.altKey) {
      if (Math.abs(px - last[0]) >= Math.abs(py - last[1])) py = last[1];
      else px = last[0];
    }
    return [px, py];
  }

  start() {
    if (this.active) return;
    this.active = true;
    setMode('draw');
    this.points = [];
    this.tools.classList.replace('d-none', 'd-flex');
    $('room3d-help-text').textContent = t('Click to add a point · Alt for a free angle · Backspace removes the last · Enter finishes · Esc cancels');
    $('room3d-help').classList.remove('d-none');
    const viewer = this.viewer;
    viewer.select(null);
    viewer.onFloorMove = (point, event) => viewer.setDraft([...this.points, this.snap(point, event)]);
    viewer.onFloorClick = (point, event) => {
      const next = this.snap(point, event);
      const last = this.points[this.points.length - 1];
      if (last && last[0] === next[0] && last[1] === next[1]) return;
      this.points.push(next);
      this.finishButton.disabled = this.points.length < 2;
      viewer.setDraft(this.points);
    };
    viewer.setView('top');
  }

  stop() {
    this.active = false;
    setMode(null);
    this.points = [];
    this.finishButton.disabled = true;
    this.tools.classList.replace('d-flex', 'd-none');
    $('room3d-help').classList.add('d-none');
    infoEl.classList.add('d-none');
    this.viewer.onFloorMove = this.viewer.onFloorClick = null;
    this.viewer.setDraft(null);
  }

  onKey(event) {
    if (!this.active || event.target.closest?.('input, select, textarea')) return;
    if (event.key === 'Escape') this.stop();
    else if (event.key === 'Enter' && this.points.length >= 2) this.finish();
    else if (event.key === 'Backspace') {
      event.preventDefault();
      this.points.pop();
      this.finishButton.disabled = this.points.length < 2;
      this.viewer.setDraft(this.points);
    }
  }

  // The path is drawn: ask for the properties of the tray, then save it
  finish() {
    if (this.points.length < 2) return;
    const viewer = this.viewer;
    viewer.onFloorMove = viewer.onFloorClick = null;
    viewer.setDraft(this.points);
    const length = this.points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - this.points[i][0], p[1] - this.points[i][1]), 0);
    const count = (viewer.data.trays || []).length + 1;
    infoTitle.textContent = t('New cable tray');
    infoBody.innerHTML = `
      <div class="mb-2"><label class="form-label mb-1">${t('Name')}</label>
        <input type="text" class="form-control form-control-sm" id="room3d-tray-name" value="${escapeHtml(t('Tray {n}', { n: count }))}" maxlength="100"></div>
      <div class="mb-2"><label class="form-label mb-1">${t('Type')}</label>
        <select class="form-select form-select-sm" id="room3d-tray-type">
          <option value="ladder">${t('Cable ladder')}</option><option value="basket">${t('Wire basket')}</option>
          <option value="trunking">${t('Trunking')}</option><option value="conduit">${t('Conduit')}</option>
        </select></div>
      <div class="mb-2"><label class="form-label mb-1">${t('Carries')}</label>
        <select class="form-select form-select-sm" id="room3d-tray-category">
          <option value="any">${t('Any cable')}</option><option value="data">${t('Data only')}</option>
          <option value="power">${t('Power only')}</option>
        </select></div>
      <div class="row g-2 mb-2">
        <div class="col-6"><label class="form-label mb-1">${t('Elevation (mm)')}</label>
          <input type="number" class="form-control form-control-sm" id="room3d-tray-elevation" value="2300" step="50"></div>
        <div class="col-6"><label class="form-label mb-1">${t('Width (mm)')}</label>
          <input type="number" class="form-control form-control-sm" id="room3d-tray-width" value="300" min="10" step="50"></div>
      </div>
      <div class="text-secondary small mb-2">${t('{n} points, {length} m', { n: this.points.length, length: (length / 1000).toFixed(2) })}.
        ${t('Use a negative elevation for a tray under the raised floor.')}</div>
      <div class="text-danger small mb-2" id="room3d-tray-error"></div>
      <button type="button" class="btn btn-sm btn-success" id="room3d-tray-save"><i class="mdi mdi-content-save"></i> ${t('Create')}</button>`;
    infoEl.classList.remove('d-none');
    $('room3d-tray-name').select();
    $('room3d-tray-save').addEventListener('click', () => this.save());
  }

  async save() {
    const error = $('room3d-tray-error');
    error.textContent = '';
    try {
      const response = await fetch(host.dataset.traysUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRFToken': host.dataset.csrfToken },
        body: JSON.stringify({
          room: Number(host.dataset.roomId),
          name: $('room3d-tray-name').value.trim(),
          type: $('room3d-tray-type').value,
          category: $('room3d-tray-category').value,
          elevation: Number($('room3d-tray-elevation').value),
          width: Number($('room3d-tray-width').value),
          path: this.points,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const messages = Object.entries(body).map(([field, value]) => `${field}: ${[].concat(value).join(' ')}`);
        throw new Error(messages.join(' · ') || `${response.status} ${response.statusText}`);
      }
    } catch (failure) {
      error.textContent = failure.message;
      return;
    }
    this.stop();
    await this.onCreated();
  }
}

// ---------------------------------------------------------------------------------------------
// Tray editor: move the points of the trays, add and remove points, change their properties
// ---------------------------------------------------------------------------------------------

const TRAY_SNAP = 100;

class TrayEditor {
  constructor(viewer, reload, onSaved) {
    this.viewer = viewer;
    this.reload = reload;        // () => Promise<scene>
    this.onSaved = onSaved;      // () => Promise, after everything was saved
    this.active = false;
    this.selectedId = null;
    this.vertex = null;          // index of the selected point of the selected tray
    this.history = [];
    this.dirty = new Set();      // ids of the trays changed since the last save
    this.deleted = [];           // trays removed since the last save: {id, name}
    this.drag = null;
    this.handles = null;

    this.button = $('room3d-trayedit');
    this.tools = $('room3d-trayedit-tools');
    this.undoButton = $('room3d-trayedit-undo');
    this.saveButton = $('room3d-trayedit-save');
    this.button.addEventListener('click', () => this.enter());
    this.undoButton.addEventListener('click', () => this.undo());
    this.saveButton.addEventListener('click', () => this.save());
    $('room3d-trayedit-cancel').addEventListener('click', () => this.cancel());
    document.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('beforeunload', (e) => { if (this.active && this.changed) e.preventDefault(); });
  }

  get data() { return this.viewer.data; }
  get room() { return this.data.room; }
  get selected() { return this.data.trays.find((tray) => tray.id === this.selectedId) || null; }
  get changed() { return this.dirty.size > 0 || this.deleted.length > 0; }

  enter() {
    if (this.active) return;
    this.active = true;
    setMode('trays');
    this.history = [];
    this.dirty = new Set();
    this.deleted = [];
    this.selectedId = null;
    this.vertex = null;
    this.tools.classList.replace('d-none', 'd-flex');
    $('room3d-help-text').textContent = t('Click a tray · drag a point, or the tray itself · small points add a point · Del removes the selected point · Ctrl+Z undo');
    $('room3d-help').classList.remove('d-none');
    const viewer = this.viewer;
    viewer.select(null);
    viewer.tool = this;
    viewer.afterBuild = () => this.afterBuild();
    // Trays must be visible to be edited
    viewer.show.trays = true;
    document.querySelector('[data-room3d-toggle="trays"]')?.classList.add('active');
    viewer.applyToggles();
    this.afterBuild();
    this.message('');
  }

  leave() {
    this.active = false;
    setMode(null);
    clearTimeout(this.previewTimer);
    this.selectedId = null;
    this.vertex = null;
    this.tools.classList.replace('d-flex', 'd-none');
    $('room3d-help').classList.add('d-none');
    infoEl.classList.add('d-none');
    const viewer = this.viewer;
    viewer.tool = null;
    viewer.afterBuild = null;
    viewer.canvas.style.cursor = '';
    this.clearHandles();
    viewer.requestRender();
    describe(this.data);
  }

  // The scene was rebuilt: handles are put back
  afterBuild() {
    this.refresh();
  }

  message(text, error = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('text-danger', error);
    statusEl.classList.toggle('text-secondary', !error);
  }

  // --- handles -------------------------------------------------------------------------------

  clearHandles() {
    if (this.handles) this.viewer.scene.remove(this.handles);
    this.handles = null;
  }

  drawHandles() {
    this.clearHandles();
    const tray = this.selected;
    if (!tray) { this.viewer.requestRender(); return; }
    const colors = this.viewer.colors;
    const y = (tray.elevation + tray.depth) * MM + 0.02;
    const group = new THREE.Group();
    const add = (x, z, radius, colour, opacity, userData) => {
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(radius, 16, 12),
        new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity, depthTest: false })
      );
      mesh.position.set(x * MM, y, z * MM);
      mesh.renderOrder = 20;
      mesh.userData = userData;
      group.add(mesh);
    };
    tray.path.forEach(([x, z], index) => {
      add(x, z, 0.09, index === this.vertex ? colors.cableSelected : colors.selected, 1, { handle: 'vertex', index });
    });
    for (let i = 0; i < tray.path.length - 1; i++) {
      const [ax, ay] = tray.path[i], [bx, by] = tray.path[i + 1];
      if (Math.hypot(bx - ax, by - ay) < 3 * TRAY_SNAP) continue;
      add((ax + bx) / 2, (ay + by) / 2, 0.055, colors.selected, 0.55, { handle: 'middle', index: i });
    }
    this.handles = group;
    this.viewer.scene.add(group);
    this.viewer.requestRender();
  }

  // --- state ---------------------------------------------------------------------------------

  snapshot() {
    return JSON.stringify({
      trays: this.data.trays.map(({ report, ...tray }) => tray),
      dirty: [...this.dirty],
      deleted: this.deleted,
    });
  }

  // Ask the server what the cables become with the trays as they are now, and show it
  schedulePreview() {
    clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(async () => {
      // Back to what is saved (everything undone): show the saved state again, not a preview of it
      if (!this.changed) {
        this.previewTicket = (this.previewTicket || 0) + 1;
        if (this.previewed) await this.onSaved(false);
        this.previewed = false;
        return;
      }
      this.previewed = true;
      const ticket = this.previewTicket = (this.previewTicket || 0) + 1;
      const trays = this.data.trays.map(({ id, name, category, elevation, width, depth, path }) => (
        { id, name, category, elevation, width, depth, path }
      ));
      try {
        const report = await this.onPreview(trays);
        // A newer change, or the end of the editing, makes this answer out of date
        if (this.active && ticket === this.previewTicket) this.showPreview(report);
      } catch (error) {
        if (this.active) this.message(`${t('Preview')}: ${error.message}`, true);
      }
    }, 120);
  }

  commit(before, trayId) {
    this.history.push(before);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    if (trayId !== undefined) this.dirty.add(trayId);
    this.failed = false;
    this.schedulePreview();
  }

  undo() {
    const before = this.history.pop();
    if (!before) return;
    const state = JSON.parse(before);
    this.data.trays = state.trays;
    this.dirty = new Set(state.dirty);
    this.deleted = state.deleted;
    if (!this.selected) { this.selectedId = null; this.vertex = null; }
    else if (this.vertex !== null && this.vertex >= this.selected.path.length) this.vertex = null;
    this.viewer.build(this.data, false);
    this.schedulePreview();
  }

  // Bring handles, toolbar and panel in line with the state
  refresh(panel = true) {
    this.drawHandles();
    this.undoButton.disabled = !this.history.length;
    this.saveButton.disabled = !this.changed;
    if (!this.failed) this.message(this.changed ? t('Unsaved changes') : '');
    if (panel) this.renderPanel();
    else this.updatePanelFigures();
  }

  // --- pointer (called by the viewer) ----------------------------------------------------------

  hits(event, objects) {
    this.viewer.setRay(event);
    return this.viewer.raycaster.intersectObjects(objects, false);
  }

  trayAt(event) {
    const meshes = this.viewer.pickables.filter((object) => object.userData.kind === 'tray');
    const hit = this.hits(event, meshes)[0];
    return hit ? hit.object.userData.data : null;
  }

  hover(event) {
    if (this.handles && this.hits(event, this.handles.children).length) return 'grab';
    return this.trayAt(event) ? 'move' : '';
  }

  down(event) {
    const tray = this.selected;
    const handle = tray && this.handles ? this.hits(event, this.handles.children)[0] : null;
    if (handle) {
      const { handle: kind, index } = handle.object.userData;
      const before = this.snapshot();
      if (kind === 'middle') {
        // A new point, born in the middle of the segment, that follows the pointer
        const [ax, ay] = tray.path[index], [bx, by] = tray.path[index + 1];
        tray.path.splice(index + 1, 0, [Math.round((ax + bx) / 2), Math.round((ay + by) / 2)]);
        this.vertex = index + 1;
        this.drag = { kind: 'vertex', index: index + 1, before, moved: true };
      } else {
        this.vertex = index;
        this.drag = { kind: 'vertex', index, before, moved: false };
      }
      this.refresh();
      return true;
    }

    const hit = this.trayAt(event);
    if (!hit) return false;
    const target = this.data.trays.find((item) => item.id === hit.id);
    if (target.id !== this.selectedId) { this.selectedId = target.id; this.vertex = null; }
    const origin = this.viewer.planePoint(event, target.elevation);
    this.drag = origin
      ? { kind: 'tray', origin, path: target.path.map((point) => [...point]), before: this.snapshot(), moved: false }
      : null;
    this.refresh();
    return Boolean(this.drag);
  }

  move(event) {
    const tray = this.selected;
    if (!tray || !this.drag) return;
    const point = this.viewer.planePoint(event, tray.elevation);
    if (!point) return;
    const snap = (value) => Math.round(value / TRAY_SNAP) * TRAY_SNAP;
    const clamp = (value, limit) => Math.min(Math.max(value, 0), limit);

    if (this.drag.kind === 'vertex') {
      const next = [clamp(snap(point[0]), this.room.width), clamp(snap(point[1]), this.room.depth)];
      const current = tray.path[this.drag.index];
      if (next[0] === current[0] && next[1] === current[1]) return;
      tray.path[this.drag.index] = next;
    } else {
      // The whole tray follows, by whole steps, and stops at the walls
      let dx = snap(point[0] - this.drag.origin[0]), dy = snap(point[1] - this.drag.origin[1]);
      const xs = this.drag.path.map((p) => p[0]), ys = this.drag.path.map((p) => p[1]);
      dx = Math.min(Math.max(dx, -Math.min(...xs)), this.room.width - Math.max(...xs));
      dy = Math.min(Math.max(dy, -Math.min(...ys)), this.room.depth - Math.max(...ys));
      const moved = this.drag.path.map(([x, y]) => [x + dx, y + dy]);
      if (moved.every((p, i) => p[0] === tray.path[i][0] && p[1] === tray.path[i][1])) return;
      tray.path = moved;
    }
    this.drag.moved = true;
    this.viewer.rebuildTray(tray);
    this.refresh(false);
  }

  up() {
    const drag = this.drag;
    this.drag = null;
    const tray = this.selected;
    if (!drag || !tray || !drag.moved) { this.refresh(); return; }

    // A point dropped on its neighbour merges with it
    const before = tray.path.length;
    tray.path = tray.path.filter((point, index) => (
      index === 0 || point[0] !== tray.path[index - 1][0] || point[1] !== tray.path[index - 1][1]
    ));
    if (tray.path.length < 2) {
      // Cannot happen with two distinct points left; put the path back if it does
      tray.path = JSON.parse(drag.before).trays.find((item) => item.id === tray.id).path;
    }
    if (tray.path.length !== before) this.vertex = null;

    const unchanged = JSON.stringify(JSON.parse(drag.before).trays.find((item) => item.id === tray.id).path)
      === JSON.stringify(tray.path);
    if (!unchanged) this.commit(drag.before, tray.id);
    this.viewer.rebuildTray(tray);
    this.refresh();
  }

  // A click that started on nothing of the editor
  click() {
    this.selectedId = null;
    this.vertex = null;
    this.refresh();
  }

  // --- actions -------------------------------------------------------------------------------

  change(tray, action) {
    const before = this.snapshot();
    action();
    this.commit(before, tray.id);
    this.viewer.rebuildTray(tray);
    this.refresh();
  }

  removePoint() {
    const tray = this.selected;
    if (!tray || this.vertex === null || tray.path.length <= 2) return;
    this.change(tray, () => {
      tray.path.splice(this.vertex, 1);
      this.vertex = null;
    });
  }

  removeTray() {
    const tray = this.selected;
    if (!tray) return;
    const before = this.snapshot();
    this.data.trays = this.data.trays.filter((item) => item !== tray);
    this.deleted = [...this.deleted, { id: tray.id, name: tray.name }];
    this.dirty.delete(tray.id);
    this.commit(before);
    this.selectedId = null;
    this.vertex = null;
    this.viewer.build(this.data, false);
  }

  onKey(event) {
    if (!this.active || event.target.closest?.('input, select, textarea, [contenteditable]')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      this.undo();
    } else if (event.key === 'Escape') {
      this.click();
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && this.vertex !== null) {
      event.preventDefault();
      this.removePoint();
    }
  }

  // --- panel ---------------------------------------------------------------------------------

  renderPanel() {
    const tray = this.selected;
    if (!tray) { infoEl.classList.add('d-none'); return; }
    const option = (value, label, current) => `<option value="${value}"${value === current ? ' selected' : ''}>${label}</option>`;
    infoTitle.textContent = tray.name;
    infoBody.innerHTML = `
      <div class="mb-2"><label class="form-label mb-1">${t('Name')}</label>
        <input type="text" class="form-control form-control-sm" data-field="name" maxlength="100"></div>
      <div class="row g-2 mb-2">
        <div class="col-6"><label class="form-label mb-1">${t('Type')}</label>
          <select class="form-select form-select-sm" data-field="type_value">
            ${option('ladder', t('Cable ladder'), tray.type_value)}${option('basket', t('Wire basket'), tray.type_value)}
            ${option('trunking', t('Trunking'), tray.type_value)}${option('conduit', t('Conduit'), tray.type_value)}
          </select></div>
        <div class="col-6"><label class="form-label mb-1">${t('Carries')}</label>
          <select class="form-select form-select-sm" data-field="category">
            ${option('any', t('Any cable'), tray.category)}${option('data', t('Data only'), tray.category)}
            ${option('power', t('Power only'), tray.category)}
          </select></div>
      </div>
      <div class="row g-2 mb-2">
        <div class="col-4"><label class="form-label mb-1">${t('Elevation')}</label>
          <input type="number" class="form-control form-control-sm" data-field="elevation" step="50"></div>
        <div class="col-4"><label class="form-label mb-1">${t('Width')}</label>
          <input type="number" class="form-control form-control-sm" data-field="width" min="10" step="50"></div>
        <div class="col-4"><label class="form-label mb-1">${t('Depth')}</label>
          <input type="number" class="form-control form-control-sm" data-field="depth" min="10" step="10"></div>
      </div>
      <div class="text-secondary small mb-2" id="room3d-trayedit-figures"></div>
      <div class="d-flex gap-2">
        <button type="button" class="btn btn-sm" id="room3d-trayedit-point"><i class="mdi mdi-vector-point-minus"></i> ${t('Remove point')}</button>
        <button type="button" class="btn btn-sm btn-outline-danger" id="room3d-trayedit-delete"><i class="mdi mdi-trash-can-outline"></i> ${t('Delete tray')}</button>
      </div>`;
    infoEl.classList.remove('d-none');

    infoBody.querySelectorAll('[data-field]').forEach((input) => {
      const field = input.dataset.field;
      if (input.tagName === 'INPUT') input.value = tray[field];
      input.addEventListener('change', () => {
        const numeric = input.type === 'number';
        const value = numeric ? Number(input.value) : input.value.trim();
        if ((numeric && !Number.isFinite(value)) || value === '' || value === tray[field]) { input.value = tray[field]; return; }
        this.change(tray, () => {
          tray[field] = value;
          if (field === 'type_value') tray.type = input.selectedOptions[0].textContent;
          if (field === 'category') tray.category_label = input.selectedOptions[0].textContent;
        });
      });
    });
    $('room3d-trayedit-point').addEventListener('click', () => this.removePoint());
    $('room3d-trayedit-delete').addEventListener('click', () => this.removeTray());
    this.updatePanelFigures();
  }

  updatePanelFigures() {
    const tray = this.selected;
    const figures = $('room3d-trayedit-figures');
    if (!tray || !figures) return;
    const length = tray.path.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - tray.path[i][0], p[1] - tray.path[i][1]), 0);
    tray.length = Math.round(length);
    const point = this.vertex !== null && tray.path[this.vertex]
      ? ` · ${t('point {n} at X {x}, Y {y}', { n: this.vertex + 1, x: tray.path[this.vertex][0], y: tray.path[this.vertex][1] })}`
      : '';
    figures.textContent = t('{n} points, {length} m', { n: tray.path.length, length: (length / 1000).toFixed(2) }) + point;
    $('room3d-trayedit-point').disabled = this.vertex === null || tray.path.length <= 2;
  }

  // --- server --------------------------------------------------------------------------------

  async request(method, tray, body) {
    const response = await fetch(`${host.dataset.traysUrl}${tray.id}/`, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRFToken': host.dataset.csrfToken },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.ok) return;
    const answer = await response.json().catch(() => ({}));
    const messages = Object.entries(answer).map(([field, value]) => `${field}: ${[].concat(value).join(' ')}`);
    throw new Error(`${tray.name} — ${messages.join(' · ') || `${response.status} ${response.statusText}`}`);
  }

  async save() {
    this.saveButton.disabled = true;
    this.message(t('Saving…'));
    try {
      // One request per tray; what went through is forgotten, so that a retry only sends the rest
      for (const tray of [...this.deleted]) {
        await this.request('DELETE', tray);
        this.deleted = this.deleted.filter((item) => item.id !== tray.id);
      }
      for (const id of [...this.dirty]) {
        const tray = this.data.trays.find((item) => item.id === id);
        if (tray) {
          await this.request('PATCH', tray, {
            name: tray.name, type: tray.type_value, category: tray.category,
            elevation: tray.elevation, width: tray.width, depth: tray.depth, path: tray.path,
          });
        }
        this.dirty.delete(id);
      }
    } catch (error) {
      this.failed = true;
      this.history = [];
      this.message(error.message, true);
      this.refresh(false);
      return;
    }
    this.failed = false;
    this.viewer.afterBuild = null;
    this.viewer.build(await this.reload(), false);
    this.leave();
    statusEl.textContent = t('Trays saved');
    await this.onSaved(true);
  }

  async cancel() {
    if (this.changed && !window.confirm(t('Discard the changes made to the trays?'))) return;
    const reloadNeeded = this.changed || this.history.length > 0;
    this.failed = false;
    this.dirty = new Set();
    this.deleted = [];
    if (reloadNeeded) {
      this.viewer.afterBuild = null;
      this.viewer.build(await this.reload(), false);
    }
    if (reloadNeeded || this.previewed) await this.onSaved(false);
    this.previewed = false;
    this.leave();
  }
}

// ---------------------------------------------------------------------------------------------
// Page: modes, toolbar, side panel, keyboard
// ---------------------------------------------------------------------------------------------

const MODES = {
  layout: { button: 'room3d-edit', tools: 'room3d-edit-tools', label: t('Placing racks') },
  trays: { button: 'room3d-trayedit', tools: 'room3d-trayedit-tools', label: t('Editing trays') },
  draw: { button: 'room3d-draw', tools: 'room3d-draw-tools', label: t('Drawing a tray') },
};

// One mode at a time: viewing, or one of the editors. The editors call this when they start and stop.
function setMode(mode) {
  app.mode = mode;
  $('room3d-card').dataset.mode = mode || 'view';
  $('room3d-mode-view').classList.toggle('active', !mode);
  for (const [name, { button, tools }] of Object.entries(MODES)) {
    const buttonEl = $(button);
    if (buttonEl) {
      buttonEl.classList.toggle('active', mode === name);
      buttonEl.disabled = Boolean(mode) && mode !== name;
    }
    const toolsEl = $(tools);
    if (toolsEl) {
      toolsEl.classList.toggle('d-none', mode !== name);
      toolsEl.classList.toggle('d-flex', mode === name);
    }
  }
  $('room3d-modebar').classList.toggle('d-none', !mode);
  $('room3d-mode-label').textContent = mode ? MODES[mode].label : '';
  if (mode) app.measure?.toggle(false);
  $('room3d-measure').disabled = Boolean(mode);
  applySide();
  if (app.viewer?.data) toggleEmpty(app.viewer.data);
}

// Leave the current mode as its Cancel button would
function leaveMode() {
  if (app.mode === 'layout') app.editor.cancel();
  else if (app.mode === 'trays') app.trayEditor.cancel();
  else if (app.mode === 'draw') app.trayTool.stop();
}

// The side panel can be hidden, except in a mode, whose tools live there
function applySide() {
  const shown = prefs.side || Boolean(app.mode);
  $('room3d-wrap').classList.toggle('room3d-side-hidden', !shown);
  $('room3d-side-toggle').classList.toggle('active', prefs.side);
}

function toggleEmpty(data) {
  $('room3d-empty').classList.toggle('d-none', data.racks.length > 0 || app.mode === 'layout' || Boolean(app.viewer?.flat));
}

// Status line, the summary of the room, and the racks not placed yet
function describe(data) {
  const devices = data.racks.reduce((sum, rack) => sum + rack.devices.length, 0);
  const room = data.room;
  statusEl.classList.remove('text-danger');
  statusEl.textContent = `${fmt(room.width / 1000, 2)} × ${fmt(room.depth / 1000, 2)} × ${fmt(room.height / 1000, 2)} m · `
    + `${tn(data.racks.length, '{n} rack', '{n} racks')} · ${tn(devices, '{n} device', '{n} devices')}`;

  const unplaced = data.unplaced || [];
  $('room3d-unplaced-count').textContent = fmt(unplaced.length);
  const canPlace = Boolean($('room3d-edit'));
  $('room3d-unplaced').innerHTML = unplaced.map((rack) => (
    `<tr><td><a href="${escapeHtml(rack.url)}">${escapeHtml(rack.name)}</a></td>`
    + `<td class="text-end">${fmt(rack.width)} × ${fmt(rack.depth)} mm</td>`
    + `<td class="text-end">${fmt(rack.u_height)}U</td>`
    + `<td class="text-end">${fmt(rack.devices.length)}</td>`
    + `<td class="text-end">${canPlace ? `<button type="button" class="btn btn-sm btn-ghost-primary py-0" data-place="${rack.id}"><i class="mdi mdi-cursor-move"></i> ${t('Place')}</button>` : ''}</td></tr>`
  )).join('') || `<tr><td colspan="5" class="text-secondary">${t('Every rack of the location is placed.')}</td></tr>`;

  toggleEmpty(data);
  app.overview?.render();
}

async function fetchScene() {
  const response = await fetch(host.dataset.sceneUrl, {
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

function setUpToolbar(viewer) {
  const colour = $('room3d-colour');
  colour.value = viewer.colourMode;
  colour.addEventListener('change', () => {
    viewer.setColourMode(colour.value);
    app.overview?.render();
  });

  document.querySelectorAll('[data-room3d-view]').forEach((button) => {
    button.addEventListener('click', () => viewer.setView(button.dataset.room3dView));
  });
  $('room3d-focus').addEventListener('click', () => viewer.focusSelection());

  // Layers menu
  const layersButton = $('room3d-layers-button');
  const layers = $('room3d-layers');
  const closeLayers = () => {
    layers.hidden = true;
    layersButton.setAttribute('aria-expanded', 'false');
  };
  layersButton.addEventListener('click', (event) => {
    event.stopPropagation();
    layers.hidden = !layers.hidden;
    layersButton.setAttribute('aria-expanded', String(!layers.hidden));
  });
  document.addEventListener('click', (event) => {
    if (!layers.hidden && !layers.contains(event.target)) closeLayers();
  });
  for (const input of document.querySelectorAll('[data-room3d-toggle]')) {
    input.addEventListener('change', () => {
      viewer.show[input.dataset.room3dToggle] = input.checked;
      viewer.applyToggles();
    });
  }

  $('room3d-mode-view').addEventListener('click', () => leaveMode());

  $('room3d-side-toggle').addEventListener('click', () => {
    prefs.side = !prefs.side;
    savePrefs();
    applySide();
  });
  applySide();

  const card = $('room3d-card');
  $('room3d-fullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else card.requestFullscreen?.();
  });
  document.addEventListener('fullscreenchange', () => {
    const icon = $('room3d-fullscreen').querySelector('i');
    icon.classList.toggle('mdi-fullscreen', !document.fullscreenElement);
    icon.classList.toggle('mdi-fullscreen-exit', Boolean(document.fullscreenElement));
  });

  const shortcuts = $('room3d-shortcuts');
  $('room3d-shortcuts-button').addEventListener('click', () => shortcuts.classList.toggle('d-none'));
  $('room3d-shortcuts-close').addEventListener('click', () => shortcuts.classList.add('d-none'));

  document.querySelectorAll('[data-room3d-tab]').forEach((button) => {
    button.addEventListener('click', () => switchTab(button.dataset.room3dTab));
  });

  // Racks not placed: place one from the table
  $('room3d-unplaced').addEventListener('click', (event) => {
    const button = event.target.closest('[data-place]');
    if (!button || !app.editor) return;
    if (app.mode && app.mode !== 'layout') return;
    if (!app.editor.active) app.editor.enter();
    const rack = viewer.data.unplaced.find((item) => item.id === Number(button.dataset.place));
    if (rack) app.editor.place(rack);
    card.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'nearest' });
  });
  $('room3d-empty-start')?.addEventListener('click', () => app.editor?.enter());

  // Keyboard: camera, layers, measuring. The editors handle their own keys.
  const LAYER_KEYS = { l: 'labels', w: 'walls', t: 'trays', c: 'cables' };
  document.addEventListener('keydown', (event) => {
    if (event.target.closest?.('input, select, textarea, [contenteditable]')) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '?') {
      shortcuts.classList.toggle('d-none');
      return;
    }
    if (event.key === 'Escape') {
      if (!shortcuts.classList.contains('d-none')) shortcuts.classList.add('d-none');
      else if (!layers.hidden) closeLayers();
      else if (app.measure?.active) app.measure.escape();
      else if (!app.mode) viewer.select(null);
      return;
    }
    const key = event.key.toLowerCase();
    const views = { 1: 'iso', 2: 'top', 3: 'front' };
    if (views[key]) {
      viewer.setView(views[key]);
    } else if (key === 'f') {
      viewer.focusSelection();
    } else if (key === 'm') {
      if (!app.mode) app.measure.toggle();
    } else if (LAYER_KEYS[key]) {
      const layer = LAYER_KEYS[key];
      // Trays stay visible while they are edited
      if (layer === 'trays' && app.mode === 'trays') return;
      viewer.show[layer] = !viewer.show[layer];
      viewer.applyToggles();
    } else {
      return;
    }
    event.preventDefault();
  });
}

async function main() {
  let viewer;
  try {
    viewer = new Viewer(host);
  } catch (error) {
    if (!(error instanceof WebGLUnavailable)) throw error;
    console.error(error);
    viewer = null;
  }
  const data = await fetchScene();
  $('room3d-loading').classList.add('d-none');
  if (!viewer) {
    // No 3D in this browser: the room is described and the tables are filled all the same
    viewer = flatViewer(data);
    app.viewer = viewer;
    window.room3dViewer = viewer;
    $('room3d-card').dataset.no3d = '';
    $('room3d-no3d').classList.remove('d-none');
    app.overview = new Overview($('room3d-overview'));
    const cablePanel = new CablePanel(viewer);
    app.cables = cablePanel;
    window.room3dCables = cablePanel;
    describe(data);
    cablePanel.load().catch((error) => {
      cablePanel.status.textContent = `${t('Cables')}: ${error.message}`;
    });
    return;
  }
  app.viewer = viewer;
  window.room3dViewer = viewer;
  setUpToolbar(viewer);
  viewer.build(data);

  app.overview = new Overview($('room3d-overview'));
  const cablePanel = new CablePanel(viewer);
  app.cables = cablePanel;
  window.room3dCables = cablePanel;
  viewer.onSelect = (userData) => cablePanel.setFilter(userData);
  describe(data);
  // Lengths are kept up to date by the server (setting auto_lengths): the page only reloads them
  const loadCables = () => cablePanel.load().catch((error) => {
    cablePanel.status.textContent = `${t('Cables')}: ${error.message}`;
  });
  loadCables();

  app.measure = new MeasureTool(viewer);
  app.guides = new Guides(viewer);

  if ($('room3d-edit')) {
    app.editor = new Editor(viewer, fetchScene);
    app.editor.onSaved = () => loadCables();
    window.room3dEditor = app.editor;
  }
  if ($('room3d-trayedit')) {
    app.trayEditor = new TrayEditor(viewer, fetchScene, loadCables);
    app.trayEditor.onPreview = (trays) => cablePanel.preview(trays);
    app.trayEditor.showPreview = (report) => cablePanel.set(report, false);
    window.room3dTrayEditor = app.trayEditor;
  }
  if ($('room3d-draw')) {
    app.trayTool = new TrayTool(viewer, async () => {
      const scene = await fetchScene();
      viewer.build(scene, false);
      describe(scene);
      await loadCables();
    });
    window.room3dTrayTool = app.trayTool;
  }
  $('room3d-info-close').addEventListener('click', () => {
    if (app.editor?.active) app.editor.select(null);
    else if (app.trayEditor?.active) app.trayEditor.click();
    else viewer.select(null);
  });
}

main().catch((error) => {
  $('room3d-loading')?.classList.add('d-none');
  statusEl.textContent = `${t('Error')}: ${error.message}`;
  statusEl.classList.add('text-danger');
  console.error(error);
});
