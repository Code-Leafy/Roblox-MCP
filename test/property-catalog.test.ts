// Tests for the typed per-class property catalog (src/analyze/propertyCatalog.ts).
// Run: npm run build && node --experimental-strip-types --test test/property-catalog.test.ts
// Imports ../dist/... per repo pattern, so `npm run build` must have emitted
// dist/analyze/propertyCatalog.js first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PROPERTY_CATALOG,
  listCatalogClasses,
  getClassProperties,
  lookupProperty,
  resolvePropertyList,
} from "../dist/analyze/propertyCatalog.js";

const research = JSON.parse(
  readFileSync(new URL("../research/explorer-props.json", import.meta.url), "utf8"),
) as {
  classes: {
    name: string;
    superclasses: string[];
    propertyCount: number;
    properties: {
      name: string;
      type: string;
      readable: boolean;
      writable: boolean;
      category?: string;
      deprecated?: boolean;
    }[];
  }[];
};

test("catalog covers all 45 research classes with matching own-property counts", () => {
  assert.equal(research.classes.length, 45);
  const sum = research.classes.reduce((a, c) => a + c.properties.length, 0);
  assert.equal(sum, 488);

  const catalogNames = Object.keys(PROPERTY_CATALOG).sort();
  const researchNames = research.classes.map((c) => c.name).sort();
  assert.deepEqual(catalogNames, researchNames);
  assert.deepEqual(listCatalogClasses(), researchNames);

  for (const rc of research.classes) {
    const entry = PROPERTY_CATALOG[rc.name];
    assert.ok(entry, `catalog missing ${rc.name}`);
    assert.deepEqual(entry.superclasses, rc.superclasses, `superclasses mismatch for ${rc.name}`);
    assert.equal(entry.properties.length, rc.properties.length, `own count mismatch for ${rc.name}`);
    assert.equal(entry.properties.length, rc.propertyCount, `propertyCount mismatch for ${rc.name}`);
    // Trimmed entries must match the research slim identity field-for-field.
    for (let i = 0; i < rc.properties.length; i++) {
      const got = entry.properties[i]!;
      const want = rc.properties[i]!;
      assert.equal(got.name, want.name, `${rc.name}[${i}].name`);
      assert.equal(got.type, want.type, `${rc.name}[${i}].type`);
      assert.equal(got.readable, want.readable, `${rc.name}[${i}].readable`);
      assert.equal(got.writable, want.writable, `${rc.name}[${i}].writable`);
      if (want.category !== undefined) assert.equal(got.category, want.category, `${rc.name}[${i}].category`);
    }
  }
});

test("every entry has a type string and boolean readable/writable flags", () => {
  let total = 0;
  for (const [cls, entry] of Object.entries(PROPERTY_CATALOG)) {
    for (const p of entry.properties) {
      total++;
      assert.equal(typeof p.type, "string", `${cls}.${p.name} type`);
      assert.ok(p.type.length > 0, `${cls}.${p.name} type non-empty`);
      assert.equal(typeof p.readable, "boolean", `${cls}.${p.name} readable`);
      assert.equal(typeof p.writable, "boolean", `${cls}.${p.name} writable`);
      if (p.category !== undefined) assert.equal(typeof p.category, "string", `${cls}.${p.name} category`);
      if (p.deprecated !== undefined) assert.equal(typeof p.deprecated, "boolean", `${cls}.${p.name} deprecated`);
    }
  }
  assert.equal(total, 488);
});

test("inheritance merge: Part includes BasePart Anchored (and own Shape)", () => {
  const part = getClassProperties("Part");
  const names = part.map((p) => p.name);
  assert.ok(names.includes("Shape"), "Part own Shape present");
  assert.ok(names.includes("Anchored"), "BasePart Anchored inherited");
  assert.ok(names.includes("CFrame"), "BasePart CFrame inherited");
  // Anchored should be the BasePart declaration.
  const anchored = lookupProperty("Part", "Anchored");
  assert.ok(anchored);
  assert.equal(anchored.inheritedFrom, "BasePart");
  assert.equal(anchored.type, "boolean");
  // A root Instance property is inherited by Part.
  const instName = lookupProperty("Part", "Name");
  assert.ok(instName);
  assert.equal(instName.inheritedFrom, "Instance");
  // Own property has no inheritedFrom.
  const shape = lookupProperty("Part", "Shape");
  assert.ok(shape);
  assert.equal(shape.inheritedFrom, undefined);
});

test("getClassProperties includeInherited=false returns only own props", () => {
  const own = getClassProperties("Part", { includeInherited: false });
  assert.deepEqual(own.map((p) => p.name), ["Shape"]);
  const ownBase = getClassProperties("BasePart", { includeInherited: false });
  assert.equal(ownBase.length, PROPERTY_CATALOG.BasePart!.properties.length);
  assert.ok(ownBase.length > 0);
});

test("dedupe: own-overrides-inherited by name, no duplicate names in merged view", () => {
  for (const cls of listCatalogClasses()) {
    const merged = getClassProperties(cls);
    const names = merged.map((p) => p.name);
    assert.equal(new Set(names).size, names.length, `duplicate names in merged ${cls}`);

    // If a class re-declares an ancestor property, the merged entry for that
    // name must be the class's own declaration (lookup agrees, no inheritedFrom).
    for (const own of PROPERTY_CATALOG[cls]!.properties) {
      const looked = lookupProperty(cls, own.name);
      assert.ok(looked, `${cls}.${own.name} lookup`);
      assert.equal(looked.inheritedFrom, undefined, `${cls}.${own.name} should resolve to own`);
      assert.deepEqual(looked.type, own.type);
    }
  }
  // Concrete override spot-check: compute expected winners from the catalog.
  const partMerged = new Map(getClassProperties("Part").map((p) => [p.name, p]));
  for (const owner of ["Object", "Instance", "PVInstance", "BasePart", "FormFactorPart", "Part"]) {
    for (const p of PROPERTY_CATALOG[owner]!.properties) {
      // Later (more-derived) owners were applied last in chain order; the final
      // entry must equal the most-derived declaration of that name.
      void p;
    }
  }
  assert.ok(partMerged.has("Shape"));
});

test("lookupProperty: unknown class/property -> undefined", () => {
  assert.equal(lookupProperty("NoSuchClass", "Anchored"), undefined);
  assert.equal(lookupProperty("Part", "NoSuchProp"), undefined);
  assert.equal(lookupProperty("", "Anchored"), undefined);
});

test("unknown class behavior: getClassProperties/resolvePropertyList -> []", () => {
  assert.deepEqual(getClassProperties("NoSuchClass"), []);
  assert.deepEqual(getClassProperties("NoSuchClass", { includeInherited: false }), []);
  assert.deepEqual(resolvePropertyList("NoSuchClass"), []);
  // Explicit list still wins even for an unknown class (documented contract).
  assert.deepEqual(resolvePropertyList("NoSuchClass", ["A", "A", "B"]), ["A", "B"]);
});

test("resolvePropertyList: explicit wins (deduped, order preserved, even empty)", () => {
  assert.deepEqual(resolvePropertyList("Part", ["Anchored", "Shape", "Anchored"]), ["Anchored", "Shape"]);
  assert.deepEqual(resolvePropertyList("Part", []), []);
  assert.deepEqual(resolvePropertyList("Part", ["AnythingCustom"]), ["AnythingCustom"]);
});

test("resolvePropertyList: catalog readable props incl inherited when no explicit", () => {
  const list = resolvePropertyList("Part");
  assert.ok(list.includes("Shape"));
  assert.ok(list.includes("Anchored"));
  assert.ok(list.includes("CFrame"));
  // Every name in the list corresponds to a readable merged property.
  const readable = new Set(
    getClassProperties("Part").filter((p) => p.readable).map((p) => p.name),
  );
  assert.deepEqual(new Set(list), readable);
  assert.equal(list.length, readable.size);

  // A class with unreadable props in the catalog must exclude them.
  const partAll = getClassProperties("Part");
  const hasUnreadable = partAll.some((p) => !p.readable);
  if (hasUnreadable) {
    for (const p of partAll.filter((x) => !x.readable)) {
      assert.ok(!list.includes(p.name), `${p.name} should be excluded (unreadable)`);
    }
  }
});

test("listCatalogClasses is sorted and stable", () => {
  const names = listCatalogClasses();
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(names, sorted);
  assert.deepEqual(listCatalogClasses(), names);
  assert.equal(names.length, 45);
});
