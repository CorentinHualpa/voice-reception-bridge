// Banc du fil ecrit en fin d'appel (lib/fil.js). node test/fil-test.mjs
import assert from "assert";
import { lignesEcrites } from "../lib/fil.js";
let n = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; console.log("ok - " + m); };
const X = "Je transmets votre message à l'équipe. Toute l'équipe de Motralec vous remercie pour votre appel. Très bonne soirée.";
eq(lignesEcrites([{ who: "Agent", msg: "C'est noté." }, { who: "Client", msg: "Oui." }, { who: "Agent", msg: X }, { who: "Client", msg: "" }, { who: "Agent", msg: X }, { who: "Client", msg: "Merci, au revoir." }]).map((l) => l.msg),
  ["C'est noté.", "Oui.", X, "Merci, au revoir."], "cloture coupee puis redite : une seule ligne (v26, candidature)");
eq(lignesEcrites([{ who: "Agent", msg: "Je transmets votre" }, { who: "Client", msg: " " }, { who: "Agent", msg: X }]).map((l) => l.msg), [X], "debut coupe puis texte entier : le texte entier");
eq(lignesEcrites([{ who: "Agent", msg: "Il est trois heures." }, { who: "Agent", msg: "Nous ouvrons à huit heures." }]).length, 2, "deux phrases differentes restent deux lignes");
eq(lignesEcrites([{ who: "Client", msg: "Oui." }, { who: "Agent", msg: "Oui." }]).length, 2, "meme texte, interlocuteurs differents : deux lignes");
console.log(`\n${n} verifications passees`);
