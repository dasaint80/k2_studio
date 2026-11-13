// 3D model preview for the Slice tab: shows the model on the printer's build volume and lets
// you scale it, rotate it about Z, flip it 90°, or click a face to lay it flat. For STL/OBJ the
// adjusted model is exported as a binary STL, so what you see is exactly what gets sliced.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';

const OK = 0x23b26d, BAD = 0xe0524a, Z = new THREE.Vector3(0, 0, 1);

export class ModelViewer {
  constructor(container, { onChange } = {}) {
    this.el = container;
    this.onChange = onChange || (() => {});
    this.bed = { x: 260, y: 260, z: 260 };
    this.scale = 1;
    this.rotZ = 0; // degrees, about the world Z axis
    this.base = new THREE.Quaternion(); // flips / lay-flat
    this.editable = false;
    this.layFlat = false;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 1, 5000);
    this.camera.up.set(0, 0, 1); // STL files are Z-up
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(200, -300, 500);
    this.scene.add(sun);

    this.bedGroup = new THREE.Group();
    this.scene.add(this.bedGroup);
    this.pivot = new THREE.Group(); // receives scale + rotation + placement
    this.scene.add(this.pivot);
    this.material = new THREE.MeshStandardMaterial({ color: OK, roughness: 0.55, metalness: 0.05 });

    this.ray = new THREE.Raycaster();
    this.renderer.domElement.addEventListener('pointerdown', (e) => { this._down = [e.clientX, e.clientY]; });
    this.renderer.domElement.addEventListener('pointerup', (e) => this._click(e));

    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(container);
    this.buildBed();
    this._resize();
    this._frame = () => { this.controls.update(); this.renderer.render(this.scene, this.camera); this._raf = requestAnimationFrame(this._frame); };
    this._frame();
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  _resize() {
    const w = this.el.clientWidth || 300, h = this.el.clientHeight || 300;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setBed(bed) {
    if (!bed?.x) return;
    this.bed = bed;
    this.buildBed();
    this.update();
  }

  buildBed() {
    this.bedGroup.clear();
    const { x, y, z } = this.bed;
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(x, y), new THREE.MeshStandardMaterial({ color: 0x2a3038, roughness: 0.9 }));
    plate.position.z = -0.05;
    this.bedGroup.add(plate);
    const grid = new THREE.GridHelper(Math.max(x, y), Math.round(Math.max(x, y) / 10), 0x46505c, 0x343b45);
    grid.rotation.x = Math.PI / 2; // GridHelper lies in XZ; we want XY
    this.bedGroup.add(grid);
    this.volume = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(x, y, z)), new THREE.LineBasicMaterial({ color: 0x5b6573 }));
    this.volume.position.z = z / 2;
    this.bedGroup.add(this.volume);
    // Front marker so orientation is obvious (front = -Y on Creality printers).
    const front = new THREE.Mesh(new THREE.BoxGeometry(x * 0.25, 3, 0.6), new THREE.MeshBasicMaterial({ color: 0x5b6573 }));
    front.position.set(0, -y / 2 + 4, 0.3);
    this.bedGroup.add(front);
    this._frameCamera();
  }

  _frameCamera() {
    const s = Math.max(this.bed.x, this.bed.y);
    this.camera.position.set(s * 1.0, -s * 1.6, s * 1.15);
    this.controls.target.set(0, 0, this.bed.z * 0.3);
    this.controls.update();
  }

  /** Load a File. Returns { editable, kind } or throws. STEP has no preview. */
  async load(file) {
    const ext = file.name.toLowerCase().split('.').pop();
    const buf = await file.arrayBuffer();
    let obj;
    if (ext === 'stl') obj = new THREE.Mesh(new STLLoader().parse(buf), this.material);
    else if (ext === 'obj') obj = new OBJLoader().parse(new TextDecoder().decode(buf));
    else if (ext === '3mf') obj = new ThreeMFLoader().parse(buf);
    else throw new Error('No 3D preview for this file type (it will still slice).');

    // Normalise: one material for STL/OBJ, centre geometry so rotations happen around the middle.
    let triangles = 0;
    obj.traverse((m) => {
      if (!m.isMesh) return;
      if (ext !== '3mf') m.material = this.material;
      m.geometry.computeVertexNormals();
      triangles += (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3;
    });
    if (!triangles) throw new Error('The file has no geometry.');
    this.pivot.clear();
    this.model = new THREE.Group();
    this.model.add(obj);
    obj.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(obj, true);
    const c = box.getCenter(new THREE.Vector3());
    obj.position.sub(c);
    this.pivot.add(this.model);
    this.kind = ext;
    this.editable = ext !== '3mf'; // 3MF keeps its own placement/settings; only scale applies
    this.triangles = Math.round(triangles);
    this.reset();
    return { editable: this.editable, kind: ext, triangles: this.triangles };
  }

  reset() {
    this.scale = 1;
    this.rotZ = 0;
    this.base.identity();
    this.update();
  }

  setScale(pct) { this.scale = Math.max(0.05, Math.min(5, pct / 100)); this.update(); }
  setRotZ(deg) { if (!this.editable) return; this.rotZ = ((deg % 360) + 540) % 360 - 180; this.update(); }

  /** Rotate 90° about a world axis ('x' or 'y'). */
  flip(axis) {
    if (!this.editable) return;
    const q = new THREE.Quaternion().setFromAxisAngle(axis === 'x' ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0), Math.PI / 2);
    this.base.premultiply(q);
    this.update();
  }

  setLayFlat(on) {
    this.layFlat = !!on && this.editable;
    this.renderer.domElement.style.cursor = this.layFlat ? 'crosshair' : '';
  }

  _click(e) {
    if (!this.layFlat || !this.model || !this._down) return;
    if (Math.hypot(e.clientX - this._down[0], e.clientY - this._down[1]) > 5) return; // that was a drag
    const r = this.renderer.domElement.getBoundingClientRect();
    this.ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), this.camera);
    const hit = this.ray.intersectObject(this.model, true)[0];
    if (!hit?.face) return;
    // Face normal in world space -> rotate so it points straight down onto the bed.
    const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
    const align = new THREE.Quaternion().setFromUnitVectors(n, new THREE.Vector3(0, 0, -1));
    const total = new THREE.Quaternion().setFromAxisAngle(Z, THREE.MathUtils.degToRad(this.rotZ)).multiply(this.base);
    this.base.copy(align.multiply(total));
    this.rotZ = 0;
    this.setLayFlat(false);
    this.update();
  }

  _applyTransform() {
    const q = new THREE.Quaternion().setFromAxisAngle(Z, THREE.MathUtils.degToRad(this.rotZ)).multiply(this.base);
    this.pivot.position.set(0, 0, 0);
    this.pivot.quaternion.copy(q);
    this.pivot.scale.setScalar(this.scale);
    this.pivot.updateMatrixWorld(true);
    // Sit on the bed, centred.
    const box = new THREE.Box3().setFromObject(this.model, true);
    const c = box.getCenter(new THREE.Vector3());
    this.pivot.position.set(-c.x, -c.y, -box.min.z);
    this.pivot.updateMatrixWorld(true);
    return box.getSize(new THREE.Vector3());
  }

  update() {
    if (!this.model) return this.onChange(null);
    const s = this._applyTransform();
    const { x, y, z } = this.bed;
    const fits = s.x <= x && s.y <= y && s.z <= z;
    this.material.color.setHex(fits ? OK : BAD);
    this.volume.material.color.setHex(fits ? 0x5b6573 : BAD);
    this.lastSize = { x: s.x, y: s.y, z: s.z, fits };
    this.onChange(this.state());
  }

  state() {
    return {
      size: this.lastSize,
      bed: this.bed,
      scalePct: Math.round(this.scale * 1000) / 10,
      rotZ: Math.round(this.rotZ * 10) / 10,
      editable: this.editable,
      changed: this.scale !== 1 || this.rotZ !== 0 || !this.base.equals(new THREE.Quaternion()),
      rotated: this.rotZ !== 0 || !this.base.equals(new THREE.Quaternion()),
    };
  }

  /** Largest scale (≤ current) that fits with a margin. */
  fitToBed(margin = 2) {
    const s = this.lastSize;
    if (!s) return;
    const k = Math.min((this.bed.x - 2 * margin) / s.x, (this.bed.y - 2 * margin) / s.y, (this.bed.z - margin) / s.z);
    if (k < 1) this.setScale(Math.floor(this.scale * k * 1000) / 10);
  }

  /** Z rotation (0–179°) with the smallest footprint relative to the bed. */
  bestAngle() {
    if (!this.editable || !this.model) return null;
    const saved = this.rotZ;
    this.rotZ = 0;
    this._applyTransform();
    const pts = [];
    const v = new THREE.Vector3();
    this.model.traverse((m) => {
      if (!m.isMesh) return;
      const p = m.geometry.attributes.position;
      const step = Math.max(1, Math.floor(p.count / 40000));
      for (let i = 0; i < p.count; i += step) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); pts.push(v.x, v.y); }
    });
    let best = { a: saved, score: Infinity };
    for (let a = 0; a < 180; a += 0.5) {
      const r = THREE.MathUtils.degToRad(a), c = Math.cos(r), s = Math.sin(r);
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < pts.length; i += 2) {
        const x = pts[i] * c - pts[i + 1] * s, y = pts[i] * s + pts[i + 1] * c;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const score = Math.max((x1 - x0) / this.bed.x, (y1 - y0) / this.bed.y) + Math.min(a, 180 - a) * 1e-5; // prefer small turns on ties
      if (score < best.score) best = { a, score };
    }
    this.setRotZ(best.a > 90 ? best.a - 180 : best.a);
    return this.rotZ;
  }

  /** Binary STL of the model as shown (scaled, rotated, sitting on the bed). */
  exportSTL(name = 'model.stl') {
    this.pivot.updateMatrixWorld(true);
    const data = new STLExporter().parse(this.pivot, { binary: true });
    return new File([data], name.replace(/\.(stl|obj)$/i, '') + '.stl', { type: 'model/stl' });
  }
}
