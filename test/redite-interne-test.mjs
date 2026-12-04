// Banc de la redite dans une meme reponse (lib/redite-interne.js), sans reseau.
// node test/redite-interne-test.mjs
import assert from "assert";
import { debutRedite } from "../lib/redite-interne.js";
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("ok - " + m); };
const cloture = "Je transmets votre message à l'équipe. Toute l'équipe de Motralec vous remercie pour votre appel. Très bonne journée.";
// v28 : la cloture redite, coupee des que les 5 premiers mots reviennent.
const v28 = `${cloture} Toute l'équipe de Motralec vous`;
ok(debutRedite(v28) === cloture.length + 1, "v28 : la redite commence apres la premiere cloture");
ok(v28.slice(0, debutRedite(v28)).trim() === cloture, "v28 : le texte garde est la cloture une fois");
ok(debutRedite(`${cloture} Toute l'équipe de`) === -1, "4 mots seulement : on attend encore");
// v25 : l'au revoir double.
const ar = "Au revoir, bonne soirée. Au revoir, bonne soirée.";
ok(debutRedite(ar) === 25, "v25 : « Au revoir, bonne soirée. » redit");
ok(debutRedite("Au revoir, bonne soirée. Au revoir") === 25, "au revoir court : coupe des « Au revoir »");
ok(debutRedite("Au revoir, bonne soirée. Au") === -1, "un seul mot : on attend");
ok(debutRedite("C'est noté, merci. Vous êtes dans quelle ville ?") === -1, "« C'est noté, merci. » puis question : rien");
// Ce qui n'est PAS une redite.
ok(debutRedite(cloture) === -1, "cloture seule : rien");
ok(debutRedite("Un conseiller vous rappellera au zéro neuf, trente-neuf, vingt, cinquante-huit, soixante-sept. C'est bien ça?") === -1, "lecture du numero : rien");
ok(debutRedite("C'est noté, un conseiller vous rappellera au zéro neuf. Et le numéro que je vous ai lu, c'est bien le bon?") === -1, "deux phrases differentes : rien");
ok(debutRedite("Toute l'équipe de Motralec vous remercie pour votre appel. Un conseiller va rapidement prendre contact avec vous. Très bonne soirée.") === -1, "cloture du Cas B : rien");
ok(debutRedite("Très bien. Très bien. Puis-je avoir votre nom ?") === -1, "« Très bien. » redit (2 mots) : laisse passer");
ok(debutRedite("Le samedi, l'agence est fermée. Elle est ouverte du lundi au vendredi, de huit heures à douze heures trente, puis de treize heures trente à dix-huit heures.") === -1, "horaires : rien");
ok(debutRedite("Thank you for calling Motralec. An advisor will get back to you shortly. Thank you for calling Motralec.") > 0, "anglais : redite reconnue");
console.log(`\n${n} verifications passees`);
