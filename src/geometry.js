// profiles.json point arrays -> three.js extruded geometry.
//
// Deliberately free of renderer, DOM and material concerns so the offline QA
// renderer can build the exact same geometry the browser builds.

import { Shape, ExtrudeGeometry, Box3, Vector3, Mesh, Group } from 'three';

import { DEFAULT_EXTRUSION } from './extrusion.js';

export { DEFAULT_EXTRUSION } from './extrusion.js';

function shapeFrom(outline, voids) {
  const shape = new Shape();
  shape.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) shape.lineTo(outline[i][0], outline[i][1]);
  shape.closePath();
  for (const hole of voids || []) {
    if (!hole || hole.length < 3) continue;
    const path = new Shape();
    path.moveTo(hole[0][0], hole[0][1]);
    for (let i = 1; i < hole.length; i++) path.lineTo(hole[i][0], hole[i][1]);
    path.closePath();
    shape.holes.push(path);
  }
  return shape;
}

/** Every solid shell of one part, as three.js Shapes. */
export function partShapes(profile, part) {
  const shapes = [];
  if (part === 'body') {
    if (!profile.body) return shapes;
    shapes.push(shapeFrom(profile.body, profile.voids));
    for (const s of profile.extraShells?.body || []) shapes.push(shapeFrom(s.outline, s.voids));
  } else if (part === 'lens') {
    if (!profile.lens) return shapes;
    shapes.push(shapeFrom(profile.lens, null));
    for (const s of profile.extraShells?.lens || []) shapes.push(shapeFrom(s.outline, s.voids));
  } else if (part === 'endcap') {
    if (!profile.endcap) return shapes;
    shapes.push(shapeFrom(profile.endcap.outline, profile.endcap.voids));
  }
  return shapes;
}

function extrude(shapes, depth) {
  // ExtrudeGeometry returns non-indexed geometry, so computeVertexNormals
  // gives per-face normals. Extrusions want those hard edges, not smoothing.
  return new ExtrudeGeometry(shapes, {
    depth,
    bevelEnabled: false,
    steps: 1,
    curveSegments: 1,
  });
}

/**
 * Build the three geometries for a profile.
 *
 * The endcap extrudes forward like everything else and is then translated back
 * past z=0. Negating the Z scale would also reverse it, but that inverts the
 * winding and leaves the normals pointing inward.
 */
export function buildProfileGeometries(profile, extrusion = DEFAULT_EXTRUSION) {
  const out = { body: null, lens: null, endcap: null };

  const bodyShapes = partShapes(profile, 'body');
  if (bodyShapes.length) out.body = extrude(bodyShapes, extrusion.bodyDepth);

  const lensShapes = partShapes(profile, 'lens');
  if (lensShapes.length) out.lens = extrude(lensShapes, extrusion.lensDepth);

  const capShapes = partShapes(profile, 'endcap');
  if (capShapes.length) {
    const g = extrude(capShapes, extrusion.endcapDepth);
    // Sit the endcap's back face a hair behind z=0 rather than exactly on it.
    // Coincident, back-to-back faces flicker on most GPUs at some angles.
    g.translate(0, 0, -extrusion.endcapDepth + extrusion.endcapZOffset);
    out.endcap = g;
  }

  return out;
}

/**
 * World-space bounds of every part together.
 * Framing off the body alone clips the endcap at the near plane.
 */
export function geometryBounds(geometries) {
  const box = new Box3();
  let any = false;
  for (const key of ['body', 'lens', 'endcap']) {
    const g = geometries[key];
    if (!g) continue;
    g.computeBoundingBox();
    if (!any) { box.copy(g.boundingBox); any = true; }
    else box.union(g.boundingBox);
  }
  return any ? box : new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1));
}

/**
 * A ready-to-add Group, centred on the union of its parts so rotation happens
 * about the middle of the object rather than the middle of the body.
 */
export function buildProfileGroup(profile, materials, extrusion = DEFAULT_EXTRUSION) {
  const geometries = buildProfileGeometries(profile, extrusion);
  const bounds = geometryBounds(geometries);
  const centre = bounds.getCenter(new Vector3());

  const group = new Group();
  const parts = {};
  for (const key of ['body', 'lens', 'endcap']) {
    const g = geometries[key];
    if (!g) continue;
    g.translate(-centre.x, -centre.y, -centre.z);
    const mesh = new Mesh(g, materials[key]);
    mesh.name = key;
    // The lens is transmissive; draw it after the opaque parts.
    mesh.renderOrder = key === 'lens' ? 1 : 0;
    group.add(mesh);
    parts[key] = mesh;
  }

  const size = bounds.getSize(new Vector3());
  return {
    group,
    parts,
    geometries,
    size,
    dispose() {
      for (const key of Object.keys(geometries)) {
        if (geometries[key]) geometries[key].dispose();
      }
      group.clear();
    },
  };
}
