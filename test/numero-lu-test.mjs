// node test/numero-lu-test.mjs
import assert from "node:assert/strict";
import { lectureNumero, consigneNumero } from "../lib/numero-lu.js";

const paireFr = (n) => `FR(${n})`;
let ok = 0;
const verifier = (nom, fn) => { fn(); ok++; console.log("ok -", nom); };

verifier("numero francais : paires en francais, chiffres en anglais", () => {
  const l = lectureNumero("+33939205867", paireFr);
  assert.equal(l.affiche, "09 39 20 58 67");
  assert.equal(l.fr, "FR(0939205867)");
  assert.equal(l.en, "zero, nine, three, nine, two, zero, five, eight, six, seven");
  assert.equal(l.etranger, false);
});
verifier("numero espagnol de Luis : chiffre par chiffre, jamais decoupe a la francaise", () => {
  const l = lectureNumero("+34610297173", paireFr);
  assert.equal(l.affiche, "+34610297173");
  assert.equal(l.fr, "plus, trois, quatre, six, un, zéro, deux, neuf, sept, un, sept, trois");
  assert.equal(l.en, "plus, three, four, six, one, zero, two, nine, seven, one, seven, three");
  assert.ok(!/soixante|trente/.test(l.en));
  assert.equal(l.etranger, true);
});
verifier("anglais sans un mot francais", () => {
  const l = lectureNumero("+33612345678", paireFr);
  assert.ok(!/[éè]|zéro|deux|trois/.test(l.en));
});
verifier("numero masque ou vide : pas de consigne", () => {
  assert.equal(lectureNumero("anonymous", paireFr), null);
  assert.equal(lectureNumero("", paireFr), null);
  assert.equal(consigneNumero(null), "");
});
verifier("consigne : les deux versions, et l'interdit du melange", () => {
  const c = consigneNumero(lectureNumero("+34610297173", paireFr));
  assert.ok(c.includes("en français « plus, trois"));
  assert.ok(c.includes("en anglais « plus, three"));
  assert.ok(c.includes("numéro étranger"));
  assert.ok(c.includes("Jamais un mélange"));
  assert.ok(c.includes("jamais « twenty »"));
});
console.log(`\n${ok} verifications passees`);
