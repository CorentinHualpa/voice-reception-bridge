// REOUVERTURE CALCULEE PAR LE PONT (04/12/2026, tests Dany v25, 3 h 39 un vendredi) : la consigne « le soir d'un lundi
// a jeudi, le lendemain a huit heures » a ete lue a la lettre, et Dany a dit au livreur « Elle rouvre demain a huit
// heures » alors que l'agence rouvrait le jour meme. Meme famille que « Très bonne journée » a 2 h (consigneFinAppel) :
// ce qui depend de l'heure se calcule ici et se donne tout fait dans le contexte de l'appel.
// Seulement pour un prompt qui porte une regle « Réouverture ». Les horaires viennent de la table des agences
// (AGENCES_JSON, champ horaires) ; sans eux, de la ligne de l'agence dans le prompt (« Ouvert du lundi au vendredi,
// 8h-12h30 et 13h30-18h »). Les jours feries ne sont pas connus : le prompt dit deja de ne pas les inventer.
const JOURS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const UNITES = ["zéro", "une", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze",
  "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf", "vingt", "vingt et une", "vingt-deux", "vingt-trois"];
const DIZAINES = { 2: "vingt", 3: "trente", 4: "quarante", 5: "cinquante" };
function minutesEnLettres(m) {
  if (m < 20) return UNITES[m] === "une" ? "une" : UNITES[m];
  const d = Math.floor(m / 10), u = m % 10;
  return u === 0 ? DIZAINES[d] : u === 1 ? `${DIZAINES[d]} et une` : `${DIZAINES[d]}-${UNITES[u]}`;
}
export function heureEnLettres(minutes) {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  if (h === 12 && m === 0) return "midi";
  const hh = `${UNITES[h]} heure${h > 1 ? "s" : ""}`;
  return m ? `${hh} ${minutesEnLettres(m)}` : hh;
}

const sansAccent = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// « du lundi au vendredi, de 8 heures à 12 heures 30, puis de 13 heures 30 à 18 heures » ou « lundi au vendredi, 8h-12h30 et 13h30-18h ».
export function lireHoraires(texte) {
  const t = sansAccent(texte);
  const creneaux = [];
  const mn = (h, m) => Number(h) * 60 + Number(m || 0);
  for (const x of t.matchAll(/(\d{1,2})\s*h(?:eures?)?\s*(\d{2})?\s*(?:-|a)\s*(midi|(\d{1,2})\s*h(?:eures?)?\s*(\d{2})?)/g)) {
    creneaux.push([mn(x[1], x[2]), x[3] === "midi" ? 720 : mn(x[4], x[5])]);
  }
  if (!creneaux.length) return null;
  let jours = [1, 2, 3, 4, 5];
  const p = t.match(/du (lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche) au (lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)/);
  if (p) {
    const a = JOURS.indexOf(p[1]), b = JOURS.indexOf(p[2]);
    jours = [];
    for (let j = a; ; j = (j + 1) % 7) { jours.push(j); if (j === b) break; }
  }
  return { jours, creneaux: creneaux.sort((x, y) => x[0] - y[0]) };
}

// Horaires de l'agence appelee : table des agences d'abord, sinon la ligne du prompt qui nomme l'agence (Herblay par defaut).
export function horairesAgence(instructions, agence) {
  if (agence?.horaires) { const h = lireHoraires(agence.horaires); if (h) return { nom: agence.nom, ...h }; }
  const nom = agence?.nom || "Herblay";
  const ligne = String(instructions || "").split(/\r?\n/).find((l) => /^\s*-/.test(l) && sansAccent(l).includes(sansAccent(nom)) && /ouvert/i.test(l));
  const h = ligne ? lireHoraires(ligne.slice(ligne.search(/ouvert/i))) : null;
  return h ? { nom, ...h } : null;
}

function maintenantLocal(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const v = (k) => parts.find((p) => p.type === k)?.value;
  return { jour: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(v("weekday")), minutes: Number(v("hour")) * 60 + Number(v("minute")) };
}

// v26 : « Vous êtes ouvert samedi ? » -> « fermée le samedi. Elle rouvre ce matin à huit heures. » : la reouverture
// calculee pour l'appel a servi de reponse a une question sur un autre jour.
function joursOuverture(h) {
  const semaine = [1, 2, 3, 4, 5, 6, 0]; // lundi d'abord
  const ouverts = semaine.filter((j) => h.jours.includes(j)).map((j) => JOURS[j]);
  const fermes = semaine.filter((j) => !h.jours.includes(j)).map((j) => JOURS[j]);
  const suite = (l) => (l.length > 1 ? `${l.slice(0, -1).join(", ")} et ${l[l.length - 1]}` : l[0] || "");
  return `Ce moment ne vaut que pour la suite de cet appel : si on te demande un autre jour, l'agence ouvre le ${suite(ouverts)}${fermes.length ? ` et elle est fermée le ${suite(fermes)}` : ""} ; tu réponds pour le jour demandé, sans « ce matin » ni « cet après-midi ».`;
}

// « du lundi au vendredi » quand les jours se suivent (lundi d'abord), sinon « le lundi, le mercredi et le vendredi ».
function plageJours(jours) {
  const semaine = [1, 2, 3, 4, 5, 6, 0];
  const idx = semaine.map((j, i) => (jours.includes(j) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return "";
  if (idx.length === 1) return `le ${JOURS[semaine[idx[0]]]}`;
  const suivis = idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  if (suivis) return `du ${JOURS[semaine[idx[0]]]} au ${JOURS[semaine[idx[idx.length - 1]]]}`;
  const noms = idx.map((i) => `le ${JOURS[semaine[i]]}`);
  return `${noms.slice(0, -1).join(", ")} et ${noms[noms.length - 1]}`;
}
function creneauxEnLettres(creneaux) {
  return creneaux.map(([a, b]) => `de ${heureEnLettres(a)} à ${heureEnLettres(b)}`).join(", puis ");
}

// v27 : « Vous êtes ouvert samedi ? » -> « fermée le samedi. Elle rouvre ce matin à huit heures. » La reponse pour un jour
// precis (un nom de jour, « demain », « aujourd'hui ») se calcule ici ; la note de tour la donne toute faite.
export function reponseJourDemande(instructions, agence, phrase, date = new Date(), timeZone = process.env.TIME_ZONE || "Europe/Paris") {
  const p = sansAccent(phrase);
  if (!/\b(ouverts?|ouvertes?|ouvre|ouvrez|fermes?|fermees?|fermez|horaires?|heure|open|closed)\b/.test(p)) return null;
  const h = horairesAgence(instructions, agence);
  if (!h) return null;
  const { jour } = maintenantLocal(date, timeZone);
  let cible = null, dit = null;
  const nomJour = p.match(/\b(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/);
  if (/\bdemain\b/.test(p)) { cible = (jour + 1) % 7; dit = `Demain, ${JOURS[cible]},`; }
  else if (/\baujourd'?hui\b/.test(p)) { cible = jour; dit = "Aujourd'hui,"; }
  else if (nomJour) { cible = JOURS.indexOf(nomJour[1]); dit = `Le ${nomJour[1]},`; }
  if (cible == null) return null;
  if (!h.jours.includes(cible)) return `${dit} l'agence est fermée. Elle est ouverte ${plageJours(h.jours)}, ${creneauxEnLettres(h.creneaux)}.`;
  return `${dit} l'agence est ouverte ${creneauxEnLettres(h.creneaux)}.`;
}

export function consigneReouverture(instructions, agence, date = new Date(), timeZone = process.env.TIME_ZONE || "Europe/Paris") {
  if (!/R[ée]ouverture\s*:/.test(String(instructions || ""))) return "";
  const h = horairesAgence(instructions, agence);
  if (!h) return "";
  const { jour, minutes } = maintenantLocal(date, timeZone);
  if (h.jours.includes(jour)) {
    const ouvert = h.creneaux.find(([a, b]) => minutes >= a && minutes < b);
    if (ouvert) return `Ouverture, calculée pour cet appel : l'agence ${h.nom} est OUVERTE en ce moment, jusqu'à ${heureEnLettres(ouvert[1])}. ${joursOuverture(h)}`;
  }
  for (let d = 0; d < 8; d++) {
    const j = (jour + d) % 7;
    if (!h.jours.includes(j)) continue;
    const debut = h.creneaux.map(([a]) => a).find((a) => d > 0 || a > minutes);
    if (debut == null) continue;
    const quand = d === 0 ? (debut < 720 ? "ce matin" : "cet après-midi") : d === 1 ? "demain" : JOURS[j];
    return `Réouverture, calculée pour cet appel (elle remplace ta règle de réouverture) : l'agence ${h.nom} est FERMÉE en ce moment et rouvre ${quand} à ${heureEnLettres(debut)}. Tu dis « ${quand} à ${heureEnLettres(debut)} »${d === 0 ? ", jamais « demain »" : ""}. ${joursOuverture(h)}`;
  }
  return "";
}
