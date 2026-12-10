// Stringified into the editor page; keep dependencies inside this function.
export async function placeSchematicComponent(r, { lcsc, x, y, designator, subPartName, rotation = 0, mirror = false }) {
  const ns = r.sch_PrimitiveComponent;
  const read = (component, key) => {
    const getter = "getState_" + key[0].toUpperCase() + key.slice(1);
    return typeof component?.[getter] === "function" ? component[getter]() : component?.[key];
  };
  const normalize = value => ((value % 360) + 360) % 360;
  const sticky = ["supplierId", "supplier", "manufacturer", "manufacturerId", "name", "designator", "uniqueId"];
  const devices = await r.lib_Device.getByLcscIds([lcsc]);
  const device = devices?.[0];
  if (!device) throw new Error("LCSC not resolved: " + lcsc);
  let primitiveId;
  try {
    // Some SDK builds interpret create's rotation opposite to modify's. Normalize the target pose explicitly.
    const created = await ns.create(device, x, y, subPartName || undefined, rotation, mirror, true, true);
    primitiveId = read(created, "primitiveId");
    if (!primitiveId) throw new Error("create did not return a primitive ID; inspect the schematic before retrying");
    const before = await ns.get(primitiveId);
    if (!before) throw new Error("Cannot read the created component");
    const references = Object.fromEntries(["component", "symbol", "footprint"].map(key => [key, read(before, key)?.uuid]));
    const props = { x, y, rotation, mirror };
    for (const key of sticky) {
      const value = read(before, key);
      if (value !== undefined && value !== null && value !== "") props[key] = value;
    }
    if (designator !== undefined) props.designator = designator;
    await ns.modify(primitiveId, props);
    // modify can return a stale object. Only a fresh get proves the actual canvas state.
    const after = await ns.get(primitiveId);
    if (!after) throw new Error("Cannot read the normalized component");
    const actual = { primitiveId };
    for (const key of ["x", "y", "rotation", "mirror", ...sticky, "component", "symbol", "footprint"]) {
      const value = read(after, key);
      if (value !== undefined) actual[key] = value;
    }
    if (![actual.x, actual.y, actual.rotation].every(Number.isFinite) || Math.abs(normalize(actual.rotation) - normalize(rotation)) > 1e-6 ||
      actual.mirror !== mirror || Math.abs(actual.x - x) > 1e-6 || Math.abs(actual.y - y) > 1e-6) {
      throw new Error("Placed pose did not match the requested x/y/rotation/mirror: " +
        JSON.stringify({ x: actual.x, y: actual.y, rotation: actual.rotation, mirror: actual.mirror }));
    }
    for (const key of sticky) {
      if (key in props && actual[key] !== props[key]) throw new Error("Placement normalization changed " + key);
    }
    for (const key of ["component", "symbol", "footprint"]) {
      if (references[key] && actual[key]?.uuid !== references[key]) throw new Error("Placement normalization changed " + key + " identity");
    }
    return { ...actual, requestedRotation: rotation, poseVerified: true };
  } catch (error) {
    if (!primitiveId) throw error;
    throw new Error("Component " + primitiveId + " was created but pose normalization/readback failed: " +
      (error?.message || String(error)) + ". Inspect this existing primitive before retrying; it was not created again or deleted.");
  }
}
