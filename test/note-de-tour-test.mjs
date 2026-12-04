// Banc de la note de tour d'Eleven (lib/note-de-tour.js), sans reseau.
// node test/note-de-tour-test.mjs
import assert from "assert";
import { noteDeTour } from "../lib/note-de-tour.js";

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; console.log("ok - " + msg); };
const CADRATIN = String.fromCharCode(0x2014);

// Le fil reel du 27/10 a 12:19 UTC, jusqu'a la premiere question sur la ville.
const fil = [
  { who: "Agent", msg: "Bonjour, bienvenue chez Motralec. Je suis Dany. Vous appelez pour quel sujet?" },
  { who: "Client", msg: "Une garantie." },
  { who: "Agent", msg: "Je note votre demande concernant une garantie. Pourriez-vous me donner votre prénom et votre nom, s'il vous plaît?" },
  { who: "Client", msg: "Timothée Henkel." },
  { who: "Agent", msg: "Très bien, monsieur Henkel. Quelle est votre adresse mail pour qu'on vous envoie le devis, s'il vous plaît?" },
  { who: "Client", msg: "sas.roussel.contact@gmail.com." },
  { who: "Agent", msg: "Je vous épelle pour vérifier: S, A, S, point, R, O, U, S, S, E, L, point, C, O, N, T, A, C, T, arobase gmail point com. C'est bien ça?" },
  { who: "Client", msg: "Ouais, parfait." },
];

ok(noteDeTour({ nouveau: "", dialog: fil }) === null, "rien de neuf : pas de note (la reponse part comme avant)");
ok(noteDeTour({ nouveau: "   ", dialog: fil }) === null, "que des espaces : pas de note");

const avantRelecture = noteDeTour({ nouveau: "sas.roussel.contact@gmail.com.", dialog: fil.slice(0, 5) });
ok(/« sas\.roussel\.contact@gmail\.com\. »/.test(avantRelecture), "la note cite la derniere phrase entre guillemets");
ok(!/Deja fait/.test(avantRelecture), "avant toute relecture : rien n'est annonce comme deja fait");
ok(/assemble les deux/.test(avantRelecture) && !/uniquement/.test(avantRelecture), "un email dicte en deux tours peut etre assemble (pas de « uniquement »)");

const apresConfirmation = noteDeTour({ nouveau: "Ouais, parfait.", dialog: fil });
ok(/« Ouais, parfait\. »/.test(apresConfirmation), "apres la relecture : la note cite « Ouais, parfait. »");
ok(/adresse mail a deja ete relue/.test(apresConfirmation), "la relecture de l'email est annoncee comme faite");
ok(!/question sur la ville/.test(apresConfirmation), "reponse a la relecture : rien sur la ville");

const filVille = [...fil, { who: "Agent", msg: "Merci. Vous êtes dans quelle ville, s'il vous plaît?" }];
const apresVille = noteDeTour({ nouveau: "Ce nom.", dialog: filVille });
ok(/« Ce nom\. »/.test(apresVille) && /repond a ta question sur la ville/.test(apresVille) && /telle quelle/.test(apresVille), "reponse breve a la ville : c'est la ville, prise telle quelle");
ok(/ne dis pas « c'est corrige »/.test(apresVille), "la note interdit « c'est corrige » sur la ville (le defaut du banc de refus)");
ok(/adresse mail a deja ete relue/.test(apresVille), "la relecture reste annoncee comme faite");
ok(!/question sur la ville/.test(noteDeTour({ nouveau: "Pardon ?", dialog: filVille })), "« Pardon ? » apres la question de la ville n'est pas pris pour la ville");
ok(!/question sur la ville/.test(noteDeTour({ nouveau: "Vous pouvez répéter", dialog: filVille })), "une demande de repeter n'est pas prise pour la ville");
const filNumero = [...filVille, { who: "Client", msg: "Ce nom." }, { who: "Agent", msg: "Un conseiller vous rappellera au zéro six, douze. C'est bien ça ?" }];
ok(!/question sur la ville/.test(noteDeTour({ nouveau: "Ouais.", dialog: filNumero })), "ville demandee AVANT la derniere question : la reponse suivante n'est pas prise pour la ville");

const nomEpele = [{ who: "Agent", msg: "Je vous épelle votre nom : H, E, N, K, E, L. C'est bien ça ?" }];
ok(!/adresse mail/.test(noteDeTour({ nouveau: "Oui.", dialog: nomEpele })), "un NOM epele ne compte pas comme relecture de l'email");

ok(/« Bonjour, j'ai une pompe »/.test(noteDeTour({ nouveau: "Bonjour,\n  j'ai   une pompe", dialog: [] })), "les retours a la ligne et espaces multiples sont aplatis");
ok([avantRelecture, apresConfirmation, apresVille].every((x) => !x.includes(CADRATIN)), "pas de tiret cadratin dans la note");
ok(apresVille.startsWith("(SYSTEME :") && apresVille.endsWith(")"), "meme forme que les autres messages systeme du pont");

console.log(`\n${n} verifications passees`);

// 03/12/2026 : extension de l'email et « oui » apres la relecture (tests Dany v21).
import { extensionEmail, estOui } from "../lib/note-de-tour.js";
const cas = [["lucas.bernard@free.fr.", "fr"], ["jean.moreau@orange.fr", "fr"], ["ahmed point benali arobase gmail point com", "com"], ["john.smith@gmail.com.", "com"], ["john dot smith at gmail dot com", "com"], ["contact@bertin.co.uk", "uk"], ["Paul Girard.", null], ["Argenteuil.", null], ["je suis à Paris", null]];
for (const [p, e] of cas) ok(extensionEmail(p) === e, `extension de « ${p} » = ${e} (lu : ${extensionEmail(p)})`);
const filRelu = [{ who: "Agent", msg: "Je vous épelle pour vérifier : L, U, C, A, S, point, B, E, R, N, A, R, D, arobase free point fr. C'est bien ça ?" }];
ok(/point fr/.test(noteDeTour({ nouveau: "lucas.bernard@free.fr.", dialog: [] })), "la note donne l'extension dite");
ok(/CONFIRME l'adresse/.test(noteDeTour({ nouveau: "Oui, c'est ça.", dialog: filRelu })), "« Oui, c'est ça » apres la relecture = confirmation");
ok(/CONFIRME l'adresse/.test(noteDeTour({ nouveau: "Yes, that's right.", dialog: filRelu })), "« Yes, that's right » = confirmation");
ok(!/CONFIRME/.test(noteDeTour({ nouveau: "Non, avec un Z à la fin.", dialog: filRelu })), "une correction n'est pas une confirmation");
ok(!/CONFIRME/.test(noteDeTour({ nouveau: "Oui.", dialog: [{ who: "Agent", msg: "Vous êtes dans quelle ville ?" }] })), "un oui hors relecture ne declenche rien");
ok(estOui("Ouais, parfait.") && !estOui("Non.") && !estOui("Oui mais non, avec deux L"), "estOui");
console.log(`\n${n} verifications passees (avec le lot du 03/12)`);

// 03/12/2026 nuit : marque ou reference dite par le client, redonnee telle quelle (« KSB et Alim » devenu « une alimentation »).
import fs from "node:fs";
import { referencesCitees, marquesDesInstructions } from "../lib/note-de-tour.js";
const prompt = fs.readFileSync(new URL("./bancs/marques-dany.txt", import.meta.url), "utf8");
const marques = marquesDesInstructions(prompt);
ok(marques.includes("KSB") && marques.includes("Grundfos") && marques.includes("Lowara") && marques.includes("Chauvin Arnoux") && !marques.some((m) => /rejette/.test(m)), `marques lues dans les instructions (${marques.length})`);
const egal = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m} (lu : ${JSON.stringify(a)})`);
egal(referencesCitees(["Bonjour, je cherche une pompe KSB et Alim pour un réseau de chauffage, il me faudrait un devis."], marques), ["KSB et Alim"], "KSB et Alim garde tel quel");
egal(referencesCitees(["Une Grundfos Magna 3 de quarante."], marques), ["Grundfos Magna 3"], "marque + modele + chiffre");
egal(referencesCitees(["un circulateur chauvin arnoux"], marques), ["chauvin arnoux"], "marque en deux mots, minuscules");
egal(referencesCitees(["Jean Moreau.", "Argenteuil.", "Oui c'est ça.", "OK merci, c'est pour le SAV."], marques), [], "noms, villes, OK et SAV ne declenchent rien");
egal(referencesCitees(["une pompe KSB", "oui une KSB"], marques), ["KSB"], "pas de doublon");
const noteKsb = noteDeTour({ nouveau: "Argenteuil.", dialog: [{ who: "Client", msg: "je cherche une pompe KSB et Alim pour un réseau de chauffage" }], marques });
ok(/« KSB et Alim »/.test(noteKsb) && /tels quels/.test(noteKsb), "la note redonne la reference dite plusieurs tours plus tot");
ok(!/Marque ou reference/.test(noteDeTour({ nouveau: "Argenteuil.", dialog: [], marques })), "pas de phrase de marque sans marque");
console.log(`\n${n} verifications passees (avec les marques)`);
