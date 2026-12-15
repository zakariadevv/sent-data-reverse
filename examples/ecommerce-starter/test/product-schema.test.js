import test from "node:test";
import assert from "node:assert/strict";
import { storeSchema } from "../schema.js";

const validate = storeSchema["products.catalog"].validate;
const product = (overrides = {}) => ({
  id: "canvas-bag",
  name: "Canvas bag",
  description: "A useful bag",
  price: 24,
  ...overrides
});

test("accepts valid product catalogs and optional safe image URLs", () => {
  assert.equal(validate([product()]), true);
  assert.equal(validate([product({ imageUrl: "https://cdn.example.com/bag.jpg" })]), true);
  assert.equal(validate([product({ imageUrl: "/media/123e4567-e89b-42d3-a456-426614174000.webp" })]), true);
  assert.equal(validate([]), true);
});

test("rejects non-arrays, excess products, and non-object entries", () => {
  assert.match(validate({}), /must be an array/i);
  assert.match(validate(Array.from({ length: 101 }, (_, i) => product({ id: `item-${i}` }))), /more than 100/i);
  assert.match(validate([null]), /must be an object/i);
  assert.match(validate([[]]), /must be an object/i);
});

test("rejects unknown product properties instead of publishing arbitrary data", () => {
  assert.match(validate([product({ admin: true })]), /unsupported fields/i);
  const polluted = JSON.parse('{ "id":"canvas-bag","name":"Bag","description":"","price":1,"__proto__":{"isAdmin":true} }');
  assert.match(validate([polluted]), /unsupported fields/i);
});

test("rejects blank names, malformed descriptions, and invalid numeric prices", () => {
  for (const name of ["", "   ", "\t\n"]) assert.match(validate([product({ name })]), /cannot be blank/i);
  assert.match(validate([product({ name: "x".repeat(101) })]), /1-100/i);
  assert.match(validate([product({ description: null })]), /descriptions/i);
  assert.match(validate([product({ description: "x".repeat(501) })]), /descriptions/i);
  for (const price of [NaN, Infinity, -1, 1000001, "24"]) {
    assert.match(validate([product({ price })]), /prices must be between/i);
  }
  assert.equal(validate([product({ price: 0 })]), true);
  assert.equal(validate([product({ price: 1000000 })]), true);
});

test("rejects duplicate and unsafe product identifiers", () => {
  assert.match(validate([product(), product({ id: "canvas-bag" })]), /unique/i);
  for (const id of ["", "Uppercase", "white space", "x".repeat(65), "../escape"]) {
    assert.match(validate([product({ id })]), /safe id/i);
  }
});

test("rejects unsafe, credentialed, malformed, and untrimmed image URLs", () => {
  for (const imageUrl of [
    "http://cdn.example.com/image.jpg",
    "javascript:alert(1)",
    "https://user:pass@cdn.example.com/image.jpg",
    " https://cdn.example.com/image.jpg",
    "https://cdn.example.com/image.jpg ",
    "/media/not-a-uuid.png",
    "/media/123e4567-e89b-42d3-a456-426614174000.svg",
    "x".repeat(2049),
    42
  ]) {
    assert.match(validate([product({ imageUrl })]), /image/i);
  }
  assert.equal(validate([product({ imageUrl: "https://cdn.example.com/image.jpg" })]), true);
});

test("enforces the local media UUID version and variant format", () => {
  assert.equal(validate([product({ imageUrl: "/media/123e4567-e89b-42d3-a456-426614174000.png" })]), true);
  assert.match(validate([product({ imageUrl: "/media/123e4567-e89b-02d3-a456-426614174000.png" })]), /local media/i);
  assert.match(validate([product({ imageUrl: "/media/123e4567-e89b-42d3-7456-426614174000.png" })]), /local media/i);
});
