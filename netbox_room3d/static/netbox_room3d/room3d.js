// 3D viewer and placement editor of a room.
// Draws the scene served by /api/plugins/room3d/rooms/<id>/scene/ and saves layouts to .../rooms/<id>/layout/.
// Scene lengths are millimetres; the viewer works in metres. Room X -> three x, room Y -> three z, up -> three y.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const MM = 0.001;
const RAIL_WIDTH = 0.4826; // 19 inches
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

function isDark() {
  return document.documentElement.getAttribute('data-bs-theme') === 'dark';
}

function palette() {
  return isDark()
    ? { background: 0x151a23, floor: 0x222a36, grid: 0x3a4658, wall: 0x5d6b80, frame: 0x2b323d, edge: 0x8794a8,
        front: 0x4c9aff, device: 0x7c8797, label: '#e6ebf2', labelBg: 'rgba(21,26,35,.85)',
        selected: 0xffc233, collision: 0xff4d4d, hidden: 0x6b7686,
        tray: 0xd9a441, cable: 0x35c9b4, cableSelected: 0xff5ad1, draft: 0xffc233 }
    : { background: 0xf3f5f8, floor: 0xe2e6ec, grid: 0xb9c1cd, wall: 0x8a96a8, frame: 0x3a424f, edge: 0x1f2630,
        front: 0x206bc4, device: 0x8c97a8, label: '#1f2630', labelBg: 'rgba(255,255,255,.9)',
        selected: 0xe08a00, collision: 0xd63939, hidden: 0x9aa3b0,
        tray: 0xb07a1c, cable: 0x0c8f7f, cableSelected: 0xd6249f, draft: 0xe08a00 };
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

// ---------------------------------------------------------------------------------------------
// Scene objects
// ---------------------------------------------------------------------------------------------

function makeLabel(text, colors) {
  const pad = 12;
  const font = '600 44px Inter, system-ui, sans-serif';
  const canvas = document.createElement('canvas');
  let ctx = canvas.getContext('2d');
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + pad * 2;
  canvas.height = 64;
  ctx = canvas.getContext('2d');
  ctx.font = font;
  ctx.fillStyle = colors.labelBg;
  ctx.beginPath();
  ctx.roundRect(0, 0, canvas.width, canvas.height, 12);
  ctx.fill();
  ctx.fillStyle = colors.label;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pad, canvas.height / 2 + 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, transparent: true }));
  const height = 0.16;
  sprite.scale.set(height * canvas.width / canvas.height, height, 1);
  sprite.renderOrder = 10;
  return sprite;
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
  group.add(floor);

  // Floor tiles, starting from the room origin
  const tile = room.tile_size * MM;
  const points = [];
  for (let x = 0; x <= w + 1e-6; x += tile) points.push(x, 0.002, 0, x, 0.002, d);
  for (let z = 0; z <= d + 1e-6; z += tile) points.push(0, 0.002, z, w, 0.002, z);
  group.add(new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(points, 3)),
    new THREE.LineBasicMaterial({ color: colors.grid, transparent: true, opacity: 0.7 })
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
    new THREE.MeshBasicMaterial({ color: colors.wall, transparent: true, opacity: 0.08, side: THREE.BackSide,
                                  depthWrite: false })
  );
  faces.position.copy(outline.position);
  walls.add(faces);
  group.add(walls);

  // Origin marker and axes, so that X and Y of the placements can be read off the view
  const axes = new THREE.Group();
  const arrow = (dir, color) => new THREE.ArrowHelper(dir, new THREE.Vector3(0, 0.01, 0), 0.6, color, 0.12, 0.08);
  axes.add(arrow(new THREE.Vector3(1, 0, 0), 0xd63939));
  axes.add(arrow(new THREE.Vector3(0, 0, 1), 0x2fb344));
  const lx = makeLabel('X', colors); lx.position.set(0.75, 0.08, 0); axes.add(lx);
  const ly = makeLabel('Y', colors); ly.position.set(0, 0.08, 0.75); axes.add(ly);
  axes.name = 'labels-axes';
  group.add(axes);

  return group;
}

function makeRack(rack, colors) {
  const group = new THREE.Group();
  const w = rack.width * MM, d = rack.depth * MM, h = rack.height * MM;
  const rails = rack.rails_height * MM;
  const base = Math.max((h - rails) / 2, 0);

  // Local frame: x across the rack, z along its depth with the front at -z
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshStandardMaterial({ color: rack.color || colors.frame, transparent: true, opacity: 0.22,
                                     roughness: 0.6, depthWrite: false })
  );
  body.position.y = h / 2;
  body.userData = { kind: 'rack', data: rack, rack };
  group.add(body);

  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
    new THREE.LineBasicMaterial({ color: colors.edge })
  );
  edges.position.y = h / 2;
  edges.name = 'edges';
  group.add(edges);

  // Front marker: a coloured frame on the front face and a strip on the floor in front of the rack
  const front = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.PlaneGeometry(w * 0.96, h * 0.98)),
    new THREE.LineBasicMaterial({ color: colors.front })
  );
  front.position.set(0, h / 2, -d / 2 - 0.004);
  group.add(front);
  const strip = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.06), new THREE.MeshBasicMaterial({ color: colors.front }));
  strip.rotation.x = -Math.PI / 2;
  strip.position.set(0, 0.004, -d / 2 - 0.05);
  group.add(strip);

  // Corner the cables of the rack run along: right or left seen from the front, on the front or rear face
  const cornerX = (w / 2 - 0.04) * (rack.cable_side === 'left' ? 1 : -1);
  const cornerZ = (d / 2 - 0.04) * (rack.cable_face === 'rear' ? 1 : -1);
  const riser = new THREE.Mesh(
    new THREE.CylinderGeometry(0.02, 0.02, h, 8),
    new THREE.MeshBasicMaterial({ color: colors.cable })
  );
  riser.position.set(cornerX, h / 2, cornerZ);
  group.add(riser);

  // Devices
  const deviceWidth = Math.min(RAIL_WIDTH, w * 0.9);
  for (const device of rack.devices) {
    const dh = Math.max(device.height * MM - 0.004, 0.01);
    const dd = (device.full_depth ? 0.9 : 0.45) * d;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(deviceWidth, dh, dd),
      new THREE.MeshStandardMaterial({ color: device.color || colors.device, roughness: 0.55, metalness: 0.1 })
    );
    const inset = 0.03 * d;
    const z = device.full_depth
      ? 0
      : device.face === 'rear' ? d / 2 - inset - dd / 2 : -d / 2 + inset + dd / 2;
    mesh.position.set(0, base + device.offset * MM + device.height * MM / 2, z);
    mesh.userData = { kind: 'device', data: device, rack };
    group.add(mesh);
  }

  const label = makeLabel(rack.name, colors);
  label.position.set(0, h + 0.16, 0);
  label.name = 'label';
  group.add(label);

  group.userData.rack = rack;
  group.userData.body = body;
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
function makeTube(points, radius, color) {
  const group = new THREE.Group();
  const material = new THREE.MeshBasicMaterial({ color });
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

// ---------------------------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------------------------

class Viewer {
  constructor(el) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    el.appendChild(this.renderer.domElement);
    this.canvas = this.renderer.domElement;

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.05, 500);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.01;
    this.controls.addEventListener('change', () => this.requestRender());

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this.pickables = [];
    this.groups = new Map();
    this.show = { labels: true, walls: true, trays: true, cables: true };
    this.selectedMesh = null;
    this.pending = false;
    this.cables = [];
    this.selectedCable = null;
    this.draft = null;

    // Hooks set by the tray drawing tool
    this.onFloorClick = null;  // ([x, y], event) => void
    this.onFloorMove = null;   // ([x, y], event) => void

    // Hooks set by the editor
    this.onPick = null;        // (userData or null) => void, replaces the read-only info panel
    this.onDragStart = null;   // (rack) => bool, true to start dragging it
    this.onDrag = null;        // (rack, x, y) => void, plan millimetres
    this.onDragEnd = null;     // (rack, moved) => void
    this.afterBuild = null;

    new ResizeObserver(() => this.resize()).observe(el);
    // Capture phase, so that a drag of a rack is claimed before the camera controls see the event
    el.addEventListener('pointerdown', (e) => this.onDown(e), true);
    window.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', (e) => this.onUp(e));
    this.canvas.addEventListener('pointerleave', () => { tipEl.style.display = 'none'; });

    // Follow NetBox's light / dark switch
    new MutationObserver(() => { if (this.data) this.build(this.data, false); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-bs-theme'] });
  }

  build(data, resetCamera = true) {
    this.data = data;
    this.colors = palette();
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.colors.background);
    this.pickables = [];
    this.groups = new Map();
    this.selectedMesh = null;

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x556070, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(data.room.width * MM * 0.3, data.room.height * MM * 2.5, data.room.depth * MM * 1.4);
    this.scene.add(sun);

    this.roomGroup = makeRoom(data.room, this.colors);
    this.scene.add(this.roomGroup);
    for (const item of data.hidden || []) this.scene.add(makeHidden(item, this.colors));

    for (const rack of data.racks) {
      const group = makeRack(rack, this.colors);
      this.scene.add(group);
      this.groups.set(rack.id, group);
      group.traverse((o) => { if (o.userData && o.userData.kind) this.pickables.push(o); });
    }

    this.trayGroup = new THREE.Group();
    for (const tray of data.trays || []) {
      const group = makeTray(tray, this.colors);
      this.trayGroup.add(group);
      group.traverse((o) => { if (o.userData && o.userData.kind) this.pickables.push(o); });
    }
    this.scene.add(this.trayGroup);

    this.colourTrays();

    this.cableGroup = new THREE.Group();
    this.scene.add(this.cableGroup);
    this.drawCables();
    this.setDraft(this.draft);

    this.applyToggles();
    if (resetCamera) this.setView('iso');
    this.resize();
    if (this.afterBuild) this.afterBuild();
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

  // Routes of the cables: thin lines, and a thick one for the selected cable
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

  drawCables() {
    this.cableGroup.clear();
    const material = new THREE.LineBasicMaterial({ color: this.colors.cable });
    for (const cable of this.cables) {
      if (cable.points.length < 2) continue;
      const points = cable.points.map(routePoint);
      // With a filter (cables of the selected rack, device or tray), only those are drawn, and thicker
      if (this.cableFilter) {
        if (!this.cableFilter.has(cable.id)) continue;
        if (cable.id !== this.selectedCable) {
          const tube = makeTube(points, 0.012, this.colors.cable);
          tube.name = 'selected';
          this.cableGroup.add(tube);
          continue;
        }
      }
      if (cable.id === this.selectedCable) {
        const tube = makeTube(points, 0.025, this.colors.cableSelected);
        tube.name = 'selected';
        this.cableGroup.add(tube);
      } else {
        const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), material);
        line.name = 'route';
        this.cableGroup.add(line);
      }
    }
    this.applyCableToggle();
  }

  applyCableToggle() {
    // The selected cable stays visible when the others are hidden
    for (const child of this.cableGroup.children) child.visible = this.show.cables || child.name === 'selected';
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
    this.roomGroup.getObjectByName('labels-axes').visible = this.show.labels;
    for (const group of this.groups.values()) group.getObjectByName('label').visible = this.show.labels;
    this.requestRender();
  }

  setView(name) {
    const { width, depth, height } = this.data.room;
    const w = width * MM, d = depth * MM, h = height * MM;
    const centre = new THREE.Vector3(w / 2, Math.min(h, 2.2) / 2, d / 2);
    const span = Math.max(w, d);
    const position = {
      iso: new THREE.Vector3(w / 2 - span * 0.6, span * 0.8, d / 2 + span * 0.95),
      top: new THREE.Vector3(w / 2, span * 1.45, d / 2 + 0.001),
      front: new THREE.Vector3(w / 2, h * 0.5, d / 2 + span * 1.5),
    }[name];
    this.camera.position.copy(position);
    this.controls.target.copy(name === 'top' ? new THREE.Vector3(w / 2, 0, d / 2) : centre);
    this.controls.update();
    this.requestRender();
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
    requestAnimationFrame(() => {
      this.pending = false;
      const moving = this.controls.update();
      this.renderer.render(this.scene, this.camera);
      if (moving) this.requestRender();
    });
  }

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
      const colour = collisions.has(id) ? this.colors.collision
        : id === selectedId ? this.colors.selected : this.colors.edge;
      group.getObjectByName('edges').material.color.setHex(colour);
      group.userData.body.material.opacity = id === selectedId ? 0.45 : 0.22;
    }
    this.requestRender();
  }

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
    const group = makeTray(tray, this.colors);
    this.trayGroup.add(group);
    group.traverse((o) => { if (o.userData && o.userData.kind) this.pickables.push(o); });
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
    const object = this.pick(event, !this.onDragStart);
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

  // Read-only selection of a rack or a device
  select(object) {
    if (this.selectedMesh) this.selectedMesh.material.emissive?.setHex(0x000000);
    this.selectedMesh = object;
    if (!object) {
      infoEl.classList.add('d-none');
    } else {
      object.material.emissive?.setHex(0x1d4f91);
      showInfo(object.userData);
    }
    if (this.onSelect) this.onSelect(object ? object.userData : null);
    this.requestRender();
  }
}

function row(label, value) {
  if (value === null || value === undefined || value === '') return '';
  return `<tr><th class="text-secondary fw-normal pe-3">${escapeHtml(label)}</th><td>${value}</td></tr>`;
}

function showInfo({ kind, data, rack }) {
  infoTitle.innerHTML = `<a href="${escapeHtml(data.url)}">${escapeHtml(data.name)}</a>`;
  let rows;
  if (kind === 'device') {
    rows = row(t('Rack'), `<a href="${escapeHtml(rack.url)}">${escapeHtml(rack.name)}</a>`)
      + row(t('Position'), `U${escapeHtml(data.position)} (${escapeHtml(data.u_height)}U, ${escapeHtml(FACES[data.face] || data.face)})`)
      + row(t('Model'), escapeHtml(data.model))
      + row(t('Role'), escapeHtml(data.role))
      + row(t('Status'), escapeHtml(data.status));
  } else if (kind === 'tray') {
    const report = data.report;
    rows = row(t('Type'), escapeHtml(data.type))
      + row(t('Carries'), escapeHtml(data.category_label))
      + (report ? row(t('Cables'), escapeHtml(report.cables)) : '')
      + (report ? row(t('Fill'), `<span class="${report.over ? 'text-danger fw-bold' : ''}">${escapeHtml(report.fill)} %</span>`
        + ` <span class="text-secondary">${escapeHtml(t('of {n} % allowed', { n: report.max_fill }))}</span>`) : '')
      + row(t('Elevation'), `${escapeHtml(data.elevation)} mm`)
      + row(t('Section'), `${escapeHtml(data.width)} × ${escapeHtml(data.depth)} mm`)
      + row(t('Length'), `${(data.length / 1000).toFixed(2)} m`)
      + row(t('Points'), escapeHtml(data.path.length))
      + row('', `<a href="${escapeHtml(data.url)}edit/">${t('Edit')}</a> · <a href="${escapeHtml(data.url)}delete/">${t('Delete')}</a>`);
  } else {
    rows = row(t('Role'), escapeHtml(data.role))
      + row(t('Status'), escapeHtml(data.status))
      + row(t('Height'), `${escapeHtml(data.u_height)}U`)
      + row(t('Used'), `${escapeHtml(data.used_u)}U (${escapeHtml(data.utilization)} %)`)
      + row(t('Size'), `${Math.round(data.width)} × ${Math.round(data.depth)} × ${Math.round(data.height)} mm`)
      + row(t('Position'), `X ${escapeHtml(data.x)} mm, Y ${escapeHtml(data.y)} mm, ${escapeHtml(data.rotation)}°`)
      + row(t('Cables'), `${escapeHtml(FACES[data.cable_face])}, ${escapeHtml(SIDES[data.cable_side])}`)
      + row(t('Devices'), escapeHtml(data.devices.length));
  }
  infoBody.innerHTML = `<table class="table table-sm table-borderless mb-0">${rows}</table>`;
  infoEl.classList.remove('d-none');
}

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
    this.active = true;
    this.history = [];
    this.dirty = false;
    this.editButton.classList.add('d-none');
    this.tools.classList.replace('d-none', 'd-flex');
    $('room3d-help-text').textContent = t('Drag a rack to move it · R rotate · Arrows nudge · Del remove · Ctrl+Z undo');
    $('room3d-help').classList.remove('d-none');
    $('room3d-unplaced-row').hidden = true;
    $('room3d-draw')?.classList.add('d-none');
    $('room3d-trayedit')?.classList.add('d-none');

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
    this.selectedId = null;
    this.editButton.classList.remove('d-none');
    this.tools.classList.replace('d-flex', 'd-none');
    this.pool.classList.add('d-none');
    $('room3d-help').classList.add('d-none');
    $('room3d-draw')?.classList.remove('d-none');
    $('room3d-trayedit')?.classList.remove('d-none');
    infoEl.classList.add('d-none');
    const viewer = this.viewer;
    viewer.onPick = viewer.onDragStart = viewer.onDrag = viewer.onDragEnd = viewer.afterBuild = null;
    viewer.markRacks(null, new Set());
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
          <i class="mdi mdi-close"></i> ${t('Remove')}</button>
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
// Cables: table of computed lengths under the view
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

function metres(value) {
  return value === null || value === undefined ? '—' : `${Number(value).toFixed(value < 10 ? 1 : 0).replace(/\.0$/, '')} m`;
}

class CablePanel {
  constructor(viewer) {
    this.viewer = viewer;
    this.body = $('room3d-cables');
    this.status = $('room3d-cable-status');
    this.cables = [];
    this.synced = new Set();   // cables whose length in NetBox is the computed one
    this.trays = [];
    this.order = [];
    $('room3d-order-csv').addEventListener('click', () => this.exportOrder());
    $('room3d-lengths-fill')?.addEventListener('click', () => this.write('all', false));
    $('room3d-lengths-all')?.addEventListener('click', () => {
      if (window.confirm(t('Replace the length of every routed cable of this room by the computed one?'))) {
        this.write('all', true);
      }
    });
  }

  async load({ follow = false } = {}) {
    const response = await fetch(host.dataset.cablesUrl, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const followed = this.synced;
    this.set(await response.json());
    if (follow) await this.follow(followed);
  }

  // After racks or trays changed: the cables whose length in NetBox was the computed one get the new one.
  // Lengths typed by hand, which differed from the computed ones, are left alone.
  async follow(followed) {
    if (!$('room3d-lengths-fill')) return;
    const stale = this.cables.filter((cable) => (
      followed.has(cable.id) && cable.status === 'ok' && !sameLength(cable.current, cable.length)
    ));
    if (!stale.length) return;
    await this.write(stale.map((cable) => cable.id), true);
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

  // `report` is what the server computed: {cables, trays, order}. `saved` is false for a preview.
  set(report, saved = true) {
    if (saved) {
      this.synced = new Set(report.cables
        .filter((cable) => cable.status === 'ok' && sameLength(cable.current, cable.length))
        .map((cable) => cable.id));
    }
    this.preview_shown = !saved;
    this.cables = report.cables;
    this.trays = report.trays;
    this.order = report.order;
    this.viewer.cableFilter = this.filterIds(report.cables);
    this.viewer.setCables(report.cables);
    this.viewer.setTrayReport(report.trays);
    this.render();
    this.renderTrays();
    this.renderOrder();
  }

  renderTrays() {
    $('room3d-tray-count').textContent = this.trays.length;
    $('room3d-trays').innerHTML = this.trays.map((tray) => {
      const share = Math.min(100, 100 * tray.fill / tray.max_fill);
      const colour = tray.over ? 'bg-danger' : tray.fill >= tray.max_fill * 0.75 ? 'bg-warning' : 'bg-success';
      return `<tr><td><a href="${escapeHtml(tray.url)}">${escapeHtml(tray.name)}</a></td>`
        + `<td>${escapeHtml(tray.category_label)}</td>`
        + `<td class="text-end">${escapeHtml(tray.width)} × ${escapeHtml(tray.depth)} mm</td>`
        + `<td class="text-end">${(tray.length / 1000).toFixed(2)} m</td>`
        + `<td class="text-end">${escapeHtml(tray.cables)}</td>`
        + `<td><div class="d-flex align-items-center gap-2">`
        + `<div class="progress flex-fill" title="${escapeHtml(t('{n} % allowed', { n: tray.max_fill }))}">`
        + `<div class="progress-bar ${colour}" style="width: ${share.toFixed(1)}%"></div></div>`
        + `<span class="${tray.over ? 'text-danger fw-bold' : ''}" style="min-width: 4em; text-align: right">`
        + `${escapeHtml(tray.fill)} %</span></div></td></tr>`;
    }).join('') || `<tr><td colspan="6" class="text-secondary">${t('No cable tray in this room yet.')}</td></tr>`;
    const over = this.trays.filter((tray) => tray.over).length;
    $('room3d-tray-status').textContent = over ? t('{n} over the limit', { n: over }) : '';
    $('room3d-tray-status').classList.toggle('text-danger', over > 0);
  }

  renderOrder() {
    $('room3d-order').innerHTML = this.order.map((line) => (
      `<tr><td>${line.type ? escapeHtml(line.type) : `<span class="text-secondary">${t('Unspecified')}</span>`}</td>`
      + `<td class="text-end">${metres(line.length)}${line.custom ? ` <span class="text-warning" title="${t('Longer than every standard length')}">${t('custom')}</span>` : ''}</td>`
      + `<td class="text-end">${escapeHtml(line.count)}</td>`
      + `<td class="text-end">${escapeHtml(line.total)} m</td></tr>`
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
    const shown = this.cables.filter((cable) => this.matches(cable));
    $('room3d-cable-count').textContent = this.filter ? `${shown.length} / ${this.cables.length}` : this.cables.length;
    const what = { rack: t('from rack'), device: t('from device'), tray: t('through tray') };
    $('room3d-cable-filter').innerHTML = this.filter
      ? `${what[this.filter.kind]} <strong>${escapeHtml(this.filter.name)}</strong>`
        + ` · <a href="#" id="room3d-cable-filter-clear">${t('show all')}</a>`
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
      const current = cable.current === null
        ? '<span class="text-secondary">—</span>'
        : `<span class="${cable.short ? 'text-danger fw-bold' : ''}" title="${cable.short ? t('Shorter than the route') : ''}">`
          + `${metres(cable.current)}</span>`;
      const action = ok && canWrite && cable.current !== cable.length
        ? `<button type="button" class="btn btn-sm btn-ghost-primary py-0" data-write="${cable.id}">${t('Apply')}</button>`
        : '';
      return `<tr data-cable="${cable.id}" class="${cable.id === this.viewer.selectedCable ? 'room3d-selected' : ''}">`
        + `<td><a href="${escapeHtml(cable.url)}">${escapeHtml(cable.label)}</a>`
        + (cable.type ? ` <span class="text-secondary">${escapeHtml(cable.type)}</span>` : '')
        + (cable.category === 'power' ? ` <i class="mdi mdi-flash text-warning" title="${t('Power cable')}"></i>` : '') + '</td>'
        + `<td>${end(cable.a)}</td><td>${end(cable.b)}</td>`
        + (ok
          ? `<td class="text-end">${(cable.route_length / 1000).toFixed(2)} m</td>`
            + `<td class="text-end fw-bold ${cable.too_long ? 'text-danger' : ''}" title="${cable.too_long ? t('Over the {n} m this type allows', { n: cable.max_length }) : ''}">`
            + `${metres(cable.length)}${cable.too_long ? ' <i class="mdi mdi-alert"></i>' : ''}</td>`
            + `<td class="text-end">${metres(cable.standard)}</td>`
          : `<td colspan="3" class="text-end text-warning">${escapeHtml(CABLE_STATUS[cable.status] || cable.status)}</td>`)
        + `<td class="text-end">${current}</td><td class="text-end">${action}</td></tr>`;
    }).join('') || `<tr><td colspan="8" class="text-secondary">${this.filter
      ? t('No cable for this selection.') : t('No cable ends in the racks of this room.')}</td></tr>`;

    this.body.querySelectorAll('tr[data-cable]').forEach((rowEl) => {
      rowEl.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        const id = Number(rowEl.dataset.cable);
        this.viewer.selectCable(this.viewer.selectedCable === id ? null : id);
        this.render();
      });
    });
    this.body.querySelectorAll('[data-write]').forEach((button) => {
      button.addEventListener('click', () => this.write([Number(button.dataset.write)], true));
    });

    const routed = shown.filter((cable) => cable.status === 'ok');
    const total = routed.reduce((sum, cable) => sum + cable.length, 0);
    const short = routed.filter((cable) => cable.short).length;
    const long = routed.filter((cable) => cable.too_long).length;
    this.status.textContent = routed.length
      ? t('{n} routed, {total} m to order', { n: routed.length, total: total.toFixed(1) })
        + (short ? `, ${t('{n} too short', { n: short })}` : '')
        + (long ? `, ${t('{n} over the limit of their type', { n: long })}` : '')
      : '';
    if (this.preview_shown) this.status.textContent = `${t('Preview, not saved')} · ${this.status.textContent}`;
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
      this.status.textContent = `${t('{n} lengths written', { n: body.written })} · ${this.status.textContent}`;
    } catch (error) {
      this.status.textContent = `${t('Failed')}: ${error.message}`;
    }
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
    this.active = true;
    this.points = [];
    this.button.classList.add('d-none');
    this.tools.classList.replace('d-none', 'd-flex');
    $('room3d-edit')?.classList.add('d-none');
    $('room3d-trayedit')?.classList.add('d-none');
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
    this.points = [];
    this.finishButton.disabled = true;
    this.button.classList.remove('d-none');
    this.tools.classList.replace('d-flex', 'd-none');
    $('room3d-edit')?.classList.remove('d-none');
    $('room3d-trayedit')?.classList.remove('d-none');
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
    this.active = true;
    this.history = [];
    this.dirty = new Set();
    this.deleted = [];
    this.selectedId = null;
    this.vertex = null;
    this.button.classList.add('d-none');
    this.tools.classList.replace('d-none', 'd-flex');
    $('room3d-edit')?.classList.add('d-none');
    $('room3d-trayedit')?.classList.add('d-none');
    $('room3d-draw')?.classList.add('d-none');
    $('room3d-trayedit')?.classList.add('d-none');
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
    clearTimeout(this.previewTimer);
    this.selectedId = null;
    this.vertex = null;
    this.button.classList.remove('d-none');
    this.tools.classList.replace('d-flex', 'd-none');
    $('room3d-edit')?.classList.remove('d-none');
    $('room3d-trayedit')?.classList.remove('d-none');
    $('room3d-draw')?.classList.remove('d-none');
    $('room3d-trayedit')?.classList.remove('d-none');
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

// Status line and list of unplaced racks of the read-only view
function describe(data) {
  const devices = data.racks.reduce((sum, rack) => sum + rack.devices.length, 0);
  statusEl.classList.remove('text-danger');
  statusEl.classList.add('text-secondary');
  statusEl.textContent =
    `${(data.room.width / 1000).toFixed(2)} × ${(data.room.depth / 1000).toFixed(2)} × `
    + `${(data.room.height / 1000).toFixed(2)} m — ${t('{racks} racks, {devices} devices', { racks: data.racks.length, devices })}`;

  $('room3d-unplaced').innerHTML = data.unplaced
    .map((rack) => `<a class="badge text-bg-secondary me-1 mb-1" href="${escapeHtml(rack.url)}">${escapeHtml(rack.name)}</a>`)
    .join('');
  $('room3d-unplaced-row').hidden = !data.unplaced.length;
}

async function fetchScene() {
  const response = await fetch(host.dataset.sceneUrl, {
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function main() {
  const viewer = new Viewer(host);
  window.room3dViewer = viewer;

  document.querySelectorAll('[data-room3d-view]').forEach((button) => {
    button.addEventListener('click', () => viewer.setView(button.dataset.room3dView));
  });
  document.querySelectorAll('[data-room3d-toggle]').forEach((button) => {
    button.addEventListener('click', () => {
      const key = button.dataset.room3dToggle;
      viewer.show[key] = !viewer.show[key];
      button.classList.toggle('active', viewer.show[key]);
      viewer.applyToggles();
    });
  });

  const data = await fetchScene();
  viewer.build(data);
  describe(data);

  const cablePanel = new CablePanel(viewer);
  viewer.onSelect = (userData) => cablePanel.setFilter(userData);
  window.room3dCables = cablePanel;
  const loadCables = (follow = false) => cablePanel.load({ follow }).catch((error) => {
    cablePanel.status.textContent = `${t('Cables')}: ${error.message}`;
  });
  loadCables();

  let editor = null;
  if ($('room3d-edit')) {
    editor = new Editor(viewer, fetchScene);
    editor.onSaved = () => loadCables(true);
    window.room3dEditor = editor;
  }
  let trayEditor = null;
  if ($('room3d-trayedit')) {
    trayEditor = new TrayEditor(viewer, fetchScene, loadCables);
    trayEditor.onPreview = (trays) => cablePanel.preview(trays);
    trayEditor.showPreview = (report) => cablePanel.set(report, false);
    window.room3dTrayEditor = trayEditor;
  }
  if ($('room3d-draw')) {
    window.room3dTrayTool = new TrayTool(viewer, async () => {
      const scene = await fetchScene();
      viewer.build(scene, false);
      describe(scene);
      await loadCables(true);
    });
  }
  $('room3d-info-close').addEventListener('click', () => {
    if (editor && editor.active) editor.select(null);
    else if (trayEditor && trayEditor.active) trayEditor.click();
    else viewer.select(null);
  });
}

main().catch((error) => {
  statusEl.textContent = `${t('Error')}: ${error.message}`;
  statusEl.classList.replace('text-secondary', 'text-danger');
  console.error(error);
});
