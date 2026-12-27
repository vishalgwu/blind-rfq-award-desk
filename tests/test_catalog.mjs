import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const cat = JSON.parse(readFileSync(new URL("../src/catalog.json", import.meta.url)));
const seed = JSON.parse(readFileSync(new URL("../src/market_seed.json", import.meta.url)));

test("catalog schema and unique SKUs", () => {
  assert.ok(cat.skus.length >= 21);
  const seen = new Set();
  for (const s of cat.skus) {
    assert.ok(!seen.has(s.sku), `duplicate ${s.sku}`);
    seen.add(s.sku);
    assert.ok(["bare", "node", "rack"].includes(s.asset_type), s.sku);
    assert.ok(Number.isInteger(s.gpu_count) && s.gpu_count >= 1, s.sku);
    if (s.asset_type === "bare") assert.equal(s.gpu_count, 1, s.sku);
    if (s.asset_type === "node") assert.equal(s.gpu_count, 8, s.sku);
    if (s.asset_type === "rack") assert.equal(s.gpu_count, 72, s.sku);
    assert.ok(s.vendor && s.gpu_model && s.display_name, s.sku);
  }
});

test("every SKU cited, accessed date present", () => {
  for (const s of cat.skus) {
    assert.ok(Array.isArray(s.sources) && s.sources.length >= 1, s.sku);
    for (const u of s.sources) assert.match(u, /^https:\/\//, s.sku);
    assert.equal(s.accessed_date, "2026-12-26", s.sku);
  }
});

test("nulls are honest: null spec requires explanatory note", () => {
  const specFields = ["memory_gb_per_gpu", "memory_bandwidth_tbs_per_gpu",
    "interconnect_gbs_per_gpu", "tdp_w_per_gpu"];
  for (const s of cat.skus) {
    const nulls = specFields.filter((f) => s[f] === null);
    if (nulls.length) {
      assert.ok(Array.isArray(s.notes) && s.notes.length >= 1,
        `${s.sku} has nulls ${nulls} without note`);
    }
    for (const f of specFields) {
      assert.ok(s[f] === null || (typeof s[f] === "number" && s[f] > 0),
        `${s.sku}.${f} must be positive number or null, got ${s[f]}`);
    }
  }
});

test("known vendor specs pinned", () => {
  const by = Object.fromEntries(cat.skus.map((s) => [s.sku, s]));
  assert.equal(by["h100-sxm5-bare"].memory_gb_per_gpu, 80);
  assert.equal(by["h200-sxm5-bare"].memory_gb_per_gpu, 141);
  assert.equal(by["b300-sxm6-bare"].memory_gb_per_gpu, 288);
  assert.equal(by["b300-sxm6-bare"].tdp_w_per_gpu, null); // conflicting secondary, honest null
  assert.equal(by["mi300x-bare"].memory_gb_per_gpu, 192);
  assert.equal(by["mi325x-bare"].memory_gb_per_gpu, 256);
  assert.equal(by["mi355x-bare"].memory_gb_per_gpu, 288);
  assert.equal(by["mi355x-bare"].tdp_w_per_gpu, 1400);
  assert.equal(by["gaudi-3-bare"].memory_gb_per_gpu, 128);
  assert.equal(by["gaudi-3-bare"].tdp_w_per_gpu, 900);
  assert.equal(by["gaudi-3-pcie-bare"].tdp_w_per_gpu, 600);
  assert.equal(by["gb300-nvl72-rack"].gpu_count, 72);
  assert.equal(by["h100-sxm5-node-8"].total_memory_gb, 640);
});

test("config axes complete with comparability rules", () => {
  const keys = cat.config_axes.map((a) => a.key);
  for (const k of ["system_ram_gb", "nic_speed_gbps", "storage_nvme_tb",
    "cooling", "host_cpu", "form_factor", "condition_grade"]) {
    assert.ok(keys.includes(k), `missing axis ${k}`);
  }
  for (const a of cat.config_axes) assert.ok(a.comparability && a.note, a.key);
});

test("seed gpu_slugs exist in catalog", () => {
  const slugs = new Set(cat.skus.map((s) => s.gpu_slug));
  for (const o of seed.observations) {
    assert.ok(slugs.has(o.gpu_slug), `seed slug ${o.gpu_slug} not in catalog`);
    assert.ok(o.source_url && o.accessed_date, "seed row cited");
  }
});

test("condition axis uses canonical terms incl. AS_IS lane", () => {
  const axis = cat.config_axes.find((a) => a.key === "condition_grade");
  assert.deepEqual(axis.values, ["NEW", "REFURBISHED", "USED", "AS_IS"]);
  for (const o of seed.observations)
    assert.ok(["NEW", "REFURBISHED", "USED", "AS_IS", "n/a"]
      .includes(o.condition), `seed condition ${o.condition}`);
});
