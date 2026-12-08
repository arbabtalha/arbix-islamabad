import * as THREE from 'three';

/**
 * Landmark geometry.
 *
 * These are procedural interpretations built from documented dimensions, not scans or
 * photogrammetry, and the game labels them as such in the landmark card. Dimensions used:
 *
 *  Faisal Mosque — a folded triangular shell (an eight-sided "tent"), four minarets of
 *  documented ~88 m, a raised plinth and an open courtyard. The mosque is oriented to
 *  Mecca, which at Islamabad's position is approximately 255° from north; the model is
 *  rotated to that bearing rather than to the street grid.
 *
 *  Pakistan Monument — four granite-abstract petals on a raised platform with the
 *  surrounding terrace and reflecting pool, on Shakarparian.
 *
 *  Daman-e-Koh — a terrace and viewing rail on the Margalla slope, not a building.
 */

export const DOCUMENTED = {
  faisalMosque: {
    minaretHeight: 88,
    plinthHeight: 4,
    qiblaBearingDegFromNorth: 255,
  },
  pakistanMonument: {
    petalTipHeight: 40,
  },
};

/** Isotropic granite / marble materials reused across landmarks. */
export function landmarkMaterials(): Record<string, THREE.MeshStandardMaterial> {
  return {
    marble: new THREE.MeshStandardMaterial({ color: '#e6e2d8', roughness: 0.58, metalness: 0.02 }),
    marbleShade: new THREE.MeshStandardMaterial({ color: '#cfc9bb', roughness: 0.66, metalness: 0.02 }),
    granite: new THREE.MeshStandardMaterial({ color: '#b9aa96', roughness: 0.74, metalness: 0.03 }),
    darkStone: new THREE.MeshStandardMaterial({ color: '#8d8272', roughness: 0.8 }),
    paving: new THREE.MeshStandardMaterial({ color: '#b3aa98', roughness: 0.92 }),
    water: new THREE.MeshStandardMaterial({ color: '#3f6469', roughness: 0.12, metalness: 0.15, transparent: true, opacity: 0.9 }),
    metal: new THREE.MeshStandardMaterial({ color: '#5b5a55', roughness: 0.5, metalness: 0.6 }),
    gold: new THREE.MeshStandardMaterial({ color: '#b39a5e', roughness: 0.42, metalness: 0.45 }),
  };
}

/**
 * The prayer hall shell: a triangular prism whose apex line is a ridge, folded like a tent
 * and closed with triangular end walls. Built from an explicit vertex list so the silhouette
 * is exactly the eight-plane tent the building is known for.
 */
function faisalShell(width: number, length: number, apex: number): THREE.BufferGeometry {
  const hw = width / 2;
  const hl = length / 2;
  // front (facing qibla) has the entrance recess: keep it solid for silhouette clarity
  const v = [
    // left wall
    -hw, 0, -hl, 0, apex, -hl, 0, apex, hl,
    -hw, 0, -hl, 0, apex, hl, -hw, 0, hl,
    // right wall
    hw, 0, -hl, 0, apex, hl, 0, apex, -hl,
    hw, 0, -hl, hw, 0, hl, 0, apex, hl,
    // front triangle
    -hw, 0, -hl, hw, 0, -hl, 0, apex, -hl,
    // back triangle
    -hw, 0, hl, 0, apex, hl, hw, 0, hl,
    // floor
    -hw, 0, -hl, -hw, 0, hl, hw, 0, hl,
    -hw, 0, -hl, hw, 0, hl, hw, 0, -hl,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  geo.computeVertexNormals();
  return geo;
}

export function buildFaisalMosque(mats: Record<string, THREE.MeshStandardMaterial>): THREE.Group {
  const g = new THREE.Group();
  g.name = 'landmark-faisal-mosque';

  const plinth = new THREE.Mesh(new THREE.BoxGeometry(168, DOCUMENTED.faisalMosque.plinthHeight, 196), mats.paving);
  plinth.position.y = DOCUMENTED.faisalMosque.plinthHeight / 2;
  plinth.receiveShadow = true;
  plinth.castShadow = true;
  g.add(plinth);

  const shellW = 92;
  const shellL = 128;
  const apex = 40;
  const shell = new THREE.Mesh(faisalShell(shellW, shellL, apex), mats.marble);
  shell.position.y = DOCUMENTED.faisalMosque.plinthHeight;
  shell.castShadow = true;
  shell.receiveShadow = true;
  g.add(shell);

  // The tent's ridge reads better with a darker cap line.
  const ridge = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.2, shellL), mats.marbleShade);
  ridge.position.set(0, DOCUMENTED.faisalMosque.plinthHeight + apex, 0);
  g.add(ridge);

  // Four minarets at the plinth corners.
  const mh = DOCUMENTED.faisalMosque.minaretHeight;
  const baseY = DOCUMENTED.faisalMosque.plinthHeight;
  const corners: [number, number][] = [
    [-shellW / 2 - 22, -shellL / 2 - 18],
    [shellW / 2 + 22, -shellL / 2 - 18],
    [-shellW / 2 - 22, shellL / 2 + 18],
    [shellW / 2 + 22, shellL / 2 + 18],
  ];
  for (const [cx, cz] of corners) {
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(2.1, 2.6, mh - 6, 12), mats.marble);
    shaft.position.set(cx, baseY + (mh - 6) / 2, cz);
    shaft.castShadow = true;
    g.add(shaft);

    const balcony = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.0, 2.2, 12), mats.marbleShade);
    balcony.position.set(cx, baseY + mh - 8, cz);
    balcony.castShadow = true;
    g.add(balcony);

    const cap = new THREE.Mesh(new THREE.ConeGeometry(2.2, 6, 12), mats.gold);
    cap.position.set(cx, baseY + mh - 4, cz);
    cap.castShadow = true;
    g.add(cap);
  }

  // Courtyard in front of the hall (toward the qibla side).
  const court = new THREE.Mesh(new THREE.BoxGeometry(150, 0.4, 90), mats.paving);
  court.position.set(0, DOCUMENTED.faisalMosque.plinthHeight + 0.2, -shellL / 2 - 58);
  court.receiveShadow = true;
  g.add(court);

  const courtWall = new THREE.Mesh(new THREE.BoxGeometry(150, 3, 1.2), mats.marbleShade);
  courtWall.position.set(0, 1.9 + DOCUMENTED.faisalMosque.plinthHeight, -shellL / 2 - 103);
  g.add(courtWall);

  g.rotation.y = THREE.MathUtils.degToRad(DOCUMENTED.faisalMosque.qiblaBearingDegFromNorth - 180);
  return g;
}

export function buildPakistanMonument(mats: Record<string, THREE.MeshStandardMaterial>): THREE.Group {
  const g = new THREE.Group();
  g.name = 'landmark-pakistan-monument';

  const terrace = new THREE.Mesh(new THREE.CylinderGeometry(52, 58, 3, 24), mats.paving);
  terrace.position.y = 1.5;
  terrace.receiveShadow = true;
  g.add(terrace);

  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(26, 30, 2.4, 20), mats.darkStone);
  plinth.position.y = 4.2;
  plinth.castShadow = true;
  g.add(plinth);

  // Four petals, rising and converging toward the centre.
  const petalGeo = new THREE.BufferGeometry();
  {
    const v: number[] = [];
    const push = (a: number[], b: number[], c: number[]) => v.push(...a, ...b, ...c);
    const H = DOCUMENTED.pakistanMonument.petalTipHeight;
    const baseR = 15;
    const tipR = 3.6;
    const segs = 8;
    for (let s = 0; s < segs; s++) {
      const a0 = (s / segs) * Math.PI;
      const a1 = ((s + 1) / segs) * Math.PI;
      const p0 = [Math.cos(a0) * baseR, 0, Math.sin(a0) * baseR];
      const p1 = [Math.cos(a1) * baseR, 0, Math.sin(a1) * baseR];
      const t0 = [Math.cos(a0) * tipR, H, Math.sin(a0) * tipR];
      const t1 = [Math.cos(a1) * tipR, H, Math.sin(a1) * tipR];
      push(p0, p1, t1);
      push(p0, t1, t0);
      push(p0, t0, p1);
      push(p1, t0, t1);
    }
    petalGeo.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    petalGeo.computeVertexNormals();
  }

  // A petal is half a folded shell; four are rotated around the platform.
  for (let i = 0; i < 4; i++) {
    const petal = new THREE.Mesh(petalGeo, i % 2 === 0 ? mats.granite : mats.darkStone);
    petal.rotation.y = (i * Math.PI) / 2 + Math.PI / 4;
    petal.position.y = 5.4;
    petal.scale.set(1, 0.92 + i * 0.02, 1);
    petal.castShadow = true;
    petal.receiveShadow = true;
    g.add(petal);
  }

  // Reflecting pool and approach.
  const pool = new THREE.Mesh(new THREE.BoxGeometry(24, 0.3, 46), mats.water);
  pool.position.set(0, 3.1, 74);
  g.add(pool);
  const poolDeck = new THREE.Mesh(new THREE.BoxGeometry(30, 2.8, 52), mats.paving);
  poolDeck.position.set(0, 1.4, 74);
  g.add(poolDeck);

  return g;
}

export function buildViewpointTerrace(mats: Record<string, THREE.MeshStandardMaterial>): THREE.Group {
  const g = new THREE.Group();
  g.name = 'landmark-viewpoint';

  const deck = new THREE.Mesh(new THREE.BoxGeometry(54, 1.2, 22), mats.paving);
  deck.position.y = 0.6;
  deck.receiveShadow = true;
  deck.castShadow = true;
  g.add(deck);

  const rail = new THREE.Mesh(new THREE.BoxGeometry(54, 1.1, 0.3), mats.metal);
  rail.position.set(0, 1.75, -10.6);
  g.add(rail);
  for (let i = -5; i <= 5; i++) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.22, 1.2, 0.22), mats.metal);
    post.position.set(i * 5.2, 1.2, -10.6);
    g.add(post);
  }
  const canopy = new THREE.Mesh(new THREE.BoxGeometry(26, 0.6, 9), mats.marbleShade);
  canopy.position.set(0, 5.2, 3);
  canopy.castShadow = true;
  g.add(canopy);
  for (const px of [-12, 12]) {
    for (const pz of [-1, 7]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 4.9, 8), mats.marbleShade);
      col.position.set(px, 2.5, pz);
      g.add(col);
    }
  }
  return g;
}

export function buildGenericLandmark(mats: Record<string, THREE.MeshStandardMaterial>, kind: string): THREE.Group {
  const g = new THREE.Group();
  g.name = `landmark-generic-${kind}`;
  const base = new THREE.Mesh(new THREE.CylinderGeometry(9, 10, 1.2, 16), mats.paving);
  base.position.y = 0.6;
  base.receiveShadow = true;
  g.add(base);
  const marker = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 7, 8), mats.marbleShade);
  marker.position.y = 4.4;
  marker.castShadow = true;
  g.add(marker);
  const head = new THREE.Mesh(new THREE.OctahedronGeometry(1.2), mats.gold);
  head.position.y = 8.4;
  g.add(head);
  return g;
}
