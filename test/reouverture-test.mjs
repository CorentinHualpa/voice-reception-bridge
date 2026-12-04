// Banc de la reouverture calculee (lib/reouverture.js), sans reseau.
// node test/reouverture-test.mjs
import assert from "assert";
import { consigneReouverture, lireHoraires, heureEnLettres, horairesAgence } from "../lib/reouverture.js";
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("ok - " + m); };
const prompt = "Réouverture : tu connais le jour.\n- Herblay-sur-Seine 95 (siège) : 4 rue Lavoisier. Ouvert du lundi au vendredi, 8h-12h30 et 13h30-18h.\n- Sèvres 92 : 53 bis. Ouvert du lundi au vendredi, 8h-12h et 13h30-17h.";
const herblayTable = { nom: "Herblay", horaires: "du lundi au vendredi, de 8 heures à 12 heures 30, puis de 13 heures 30 à 18 heures. Le soir, cette agence ferme à 18 heures pile" };
const sevresTable = { nom: "Sèvres", horaires: "du lundi au vendredi, de 8 heures à midi, puis de 13 heures 30 à 17 heures. Le soir, cette agence ferme à 17 heures pile" };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m} (lu : ${JSON.stringify(a)})`);
eq(lireHoraires(herblayTable.horaires), { jours: [1, 2, 3, 4, 5], creneaux: [[480, 750], [810, 1080]] }, "horaires de la table (heures en mots)");
eq(lireHoraires(sevresTable.horaires).creneaux, [[480, 720], [810, 1020]], "« à midi » lu");
eq(horairesAgence(prompt, null).creneaux, [[480, 750], [810, 1080]], "sans table : la ligne d'Herblay du prompt");
eq(horairesAgence(prompt, { nom: "Sèvres" }).creneaux, [[480, 720], [810, 1020]], "sans horaires dans la table : la ligne de Sevres du prompt");
eq([heureEnLettres(480), heureEnLettres(810), heureEnLettres(720), heureEnLettres(60)], ["huit heures", "treize heures trente", "midi", "une heure"], "heures en lettres");
// Paris = UTC+1 en decembre. 04/12/2026 est un vendredi.
const a = (iso, ag = herblayTable) => consigneReouverture(prompt, ag, new Date(iso));
ok(/rouvre ce matin à huit heures/.test(a("2026-12-04T02:39:00Z")) && /jamais « demain »/.test(a("2026-12-04T02:39:00Z")), "vendredi 3 h 39 : ce matin a huit heures (le defaut de v25)");
ok(/OUVERTE en ce moment, jusqu'à douze heures trente/.test(a("2026-12-04T09:00:00Z")), "vendredi 10 h : ouverte jusqu'a midi et demi");
ok(/rouvre cet après-midi à treize heures trente/.test(a("2026-12-04T11:45:00Z")), "vendredi 12 h 45 : cet apres-midi a 13 h 30");
ok(/rouvre lundi à huit heures/.test(a("2026-12-04T19:00:00Z")), "vendredi 20 h : lundi a huit heures");
ok(/rouvre lundi à huit heures/.test(a("2026-12-05T10:00:00Z")), "samedi : lundi");
ok(/rouvre demain à huit heures/.test(a("2026-12-07T18:30:00Z")), "lundi 19 h 30 : demain a huit heures");
ok(/OUVERTE en ce moment, jusqu'à dix-sept heures/.test(a("2026-12-07T15:30:00Z", sevresTable)), "Sevres lundi 16 h 30 : ouverte jusqu'a 17 h");
ok(/rouvre demain/.test(a("2026-12-07T16:30:00Z", sevresTable)), "Sevres lundi 17 h 30 : fermee (Herblay serait ouvert)");
ok(consigneReouverture("pas de regle", herblayTable, new Date()) === "", "sans regle « Réouverture » dans le prompt : rien");
console.log(`\n${n} verifications passees`);
const ven = a("2026-12-04T02:39:00Z");
ok(/ouvre le lundi, mardi, mercredi, jeudi et vendredi et elle est fermée le samedi et dimanche/.test(ven) && /tu réponds pour le jour demandé/.test(ven), "la consigne dit les jours d'ouverture pour une question sur un autre jour (v26, samedi)");
ok(/tu réponds pour le jour demandé/.test(a("2026-12-04T09:00:00Z")), "aussi quand l'agence est ouverte");
console.log(`\n${n} verifications passees (avec les jours)`);
