// Banc de la retenue des reponses parasites (lib/parasite.js), sans reseau.
// node test/parasite-test.mjs
import assert from "assert";
import { PARASITE_RE, peutEtreParasite } from "../lib/parasite.js";

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; console.log("ok - " + msg); };

// Ce qui reste retenu (peut encore devenir un mot parasite)
ok(peutEtreParasite(""), "un debut vide reste retenu");
ok(peutEtreParasite("   "), "un debut fait d'espaces reste retenu (sinon un analysis au morceau suivant serait dit)");
ok(peutEtreParasite("an"), "« an » peut devenir analysis");
ok(peutEtreParasite("analysis"), "« analysis » complet reste retenu");
ok(peutEtreParasite("Final"), "« Final » reste retenu");
ok(peutEtreParasite("A"), "« A » reste retenu un morceau");
ok(peutEtreParasite("Comm"), "« Comm » peut devenir commentary");

// Ce qui part a la lecture des le morceau suivant
ok(!peutEtreParasite("Avec plaisir"), "« Avec plaisir » part");
ok(peutEtreParasite("Comment"), "« Comment » reste retenu un morceau (debut de commentary)");
ok(!peutEtreParasite("Comment puis-je"), "« Comment puis-je » part");
ok(!peutEtreParasite("Finalement"), "« Finalement » part");
ok(!peutEtreParasite("Bien sûr"), "« Bien sûr » part");
ok(!peutEtreParasite("Assistez"), "« Assistez » part");

// Ce qui n'est jamais dit
ok(PARASITE_RE.test("analysis"), "« analysis » seul est parasite");
ok(PARASITE_RE.test("Final!"), "« Final! » est parasite");
ok(!PARASITE_RE.test("analysis du besoin"), "une vraie phrase qui commence par le mot ne l'est pas");
ok(!PARASITE_RE.test("Finalement, je note."), "« Finalement » n'est pas parasite");

console.log(`\n${n} cas ok`);

// 03/12/2026 : « C'est corrigé, merci. » retire apres un oui a la relecture de l'email.
import { peutEtreCorrige, retirerCorrige } from "../lib/parasite.js";
const okC = (v, m) => { if (!v) throw new Error(m); console.log("ok -", m); };
okC(["", "C", "C'est", "C'est corr", "C'est corrigé", "C'est corrigé, mer", " C’est corrigé, merci."].every(peutEtreCorrige), "les debuts de la phrase sont retenus");
okC(!peutEtreCorrige("C'est noté") && !peutEtreCorrige("Vous êtes") && !peutEtreCorrige("C'est corrigé, merci. Vous"), "le reste part");
okC(retirerCorrige("C'est corrigé, merci. Vous êtes dans quelle ville, s'il vous plaît ?") === "Vous êtes dans quelle ville, s'il vous plaît ?", "la phrase est retiree, la question reste");
okC(retirerCorrige("C'est corrigé. Vous êtes dans quelle ville ?") === "Vous êtes dans quelle ville ?", "sans merci aussi");
okC(retirerCorrige("Vous êtes dans quelle ville ?") === "Vous êtes dans quelle ville ?", "rien a retirer");
okC(retirerCorrige("C'est noté, merci.") === "C'est noté, merci.", "« c'est noté » reste");

// 04/12/2026 : « Je transmets votre message à l'équipe » une seule fois par appel, et le mot de fin d'appel calcule.
import { peutEtrePhrase, retirerPhrases, CORRIGE, TRANSMETS, dejaTransmis } from "../lib/parasite.js";
import { consigneFinAppel } from "../lib/accueil.js";
okC(["", "Je", "Je trans", "Je transmets votre message à l'équ", "Je transmets votre message à l'équipe."].every((t) => peutEtrePhrase(t, [TRANSMETS])), "les debuts de « je transmets » sont retenus");
okC(!peutEtrePhrase("Je note", [TRANSMETS]) && !peutEtrePhrase("Toute l'équipe", [TRANSMETS]), "une autre reponse part");
okC(retirerPhrases("Je transmets votre message à l'équipe. Toute l'équipe de Motralec vous remercie pour votre appel.", { transmets: true }) === "Toute l'équipe de Motralec vous remercie pour votre appel.", "la redite est retiree, la cloture reste");
okC(retirerPhrases("Je transmets votre message à l'équipe. Toute l'équipe…", { transmets: false }).startsWith("Je transmets"), "premiere fois : gardee");
okC(retirerPhrases("C'est corrigé, merci. Vous êtes dans quelle ville ?", { corrige: true }) === "Vous êtes dans quelle ville ?", "« c'est corrige » toujours retire");
okC(peutEtrePhrase("C'est cor", [CORRIGE, TRANSMETS]) && peutEtrePhrase("Je tr", [CORRIGE, TRANSMETS]), "les deux phrases ensemble");
okC(dejaTransmis("Je transmets votre message à l'équipe. Un conseiller...") && !dejaTransmis("Je note votre message."), "dejaTransmis");
const nuit = new Date("2026-12-04T01:25:00Z"), aprem = new Date("2026-12-04T14:00:00Z"), soir = new Date("2026-12-04T19:30:00Z"), matin = new Date("2026-12-04T05:30:00Z");
const P = "... Très bonne [journée ou soirée].";
okC(/« soirée »/.test(consigneFinAppel(P, nuit)) && /evening/.test(consigneFinAppel(P, nuit)), "2 h 25 du matin : soirée");
okC(/« soirée »/.test(consigneFinAppel(P, soir)), "20 h 30 : soirée");
okC(/« journée »/.test(consigneFinAppel(P, aprem)) && /a nice day/.test(consigneFinAppel(P, aprem)), "15 h : journée");
okC(/« journée »/.test(consigneFinAppel(P, matin)), "6 h 30 : journée");
okC(consigneFinAppel("prompt sans trou", nuit) === "", "pas de consigne sans le trou (Palazzo)");
console.log("lot du 04/12 : ok");
