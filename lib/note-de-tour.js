// Note de tour pour Eleven Realtime (27/10/2026, vocal de Damien).
//
// Le tampon d'entree d'Eleven n'est jamais consomme : la transcription que le MODELE recoit a chaque tour reprend tout
// l'appel depuis le decroche (creerPartNouvelle ne corrige que la console et le recap). Appel reel du 27/10 a 12:19 UTC :
// apres « Ouais, parfait. », Dany a dit « C'est corrige » ; apres la ville (« Ce nom. »), il a redemande la ville, puis
// relu l'email une seconde fois : il reentendait l'adresse dans chaque message. La note dit au modele, juste avant la
// demande de reponse, ce que le client vient VRAIMENT de dire, a quoi cela repond, et ce qui est deja fait.
// Ce qui se CALCULE (la question a laquelle la phrase repond) est dit par le code : au banc, une note qui disait seulement
// « la ville a deja ete demandee » laissait encore le modele prendre « Ce nom. » pour une correction de l'email.
import { estRelectureEmail, parleDeLaVille } from "./relecture.js";

// Une phrase qui demande de repeter n'est pas une reponse : on ne la fait pas passer pour la ville.
// Teste sur le texte sans accents (« répétez », « répéter », « repete » se valent).
const DEMANDE_DE_REPETER_RE = /\?|\b(pardon|comment|quoi|repet\w*|pas compris)\b/;
const demandeDeRepeter = (s) => DEMANDE_DE_REPETER_RE.test(s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase());

// Extension d'une adresse dite dans la phrase : « x@free.fr », « x arobase free point fr », « x at gmail dot com ».
const EXT_RE = /(?:@|\barobase\b|\bat\b)\s*[\p{L}\d.-]+?(?:\.|\s+(?:point|dot)\s+)([a-z]{2,4})\b(?![.\s]*(?:point|dot|\.)\s*[a-z])/iu;
export function extensionEmail(s) {
  const m = String(s || "").match(EXT_RE);
  return m ? m[1].toLowerCase() : null;
}
const OUI_RE = /^(oui|ouais|yes|yeah|exact|exactement|c'est ca|c'est bien ca|c'est ça|c'est bien ça|tout a fait|tout à fait|that's right|correct|right)\b/i;
// Un oui suivi d'une correction (« oui mais avec deux L ») n'est pas une confirmation.
const RESERVE_RE = /\b(mais|non|sauf|pas|avec|sans|but|except|no)\b/i;
export const estOui = (s) => {
  const t = String(s || "").trim().replace(/^(euh|alors|bah)[,\s]+/i, "");
  return OUI_RE.test(t) && !RESERVE_RE.test(t);
};

// Marques et references dites par le client (03/12/2026, tests Dany v23) : « une pompe KSB Etaline », transcrit « KSB et
// Alim », a ete reformule « une pompe KSB et une alimentation » 1 fois sur 3, malgre la consigne qui citait cet exemple.
// Le code repere le passage (une marque de la liste « Marques : » des instructions, ou un sigle en majuscules, et jusqu'a
// trois mots qui suivent) et le redonne au modele a chaque tour : il le redit tel quel, sans l'interpreter.
export function marquesDesInstructions(instructions) {
  const m = String(instructions || "").match(/^\s*Marques\s*:\s*(.+)$/im);
  if (!m) return [];
  return m[1].split(".")[0].replace(/\([^)]*\)/g, (p) => "," + p.slice(1, -1)).split(/[,.]/).map((s) => s.trim()).filter((s) => s.length >= 2 && !/^marque hors liste/i.test(s));
}
const MOTS_ARRET = new Set(["pour", "de", "du", "des", "a", "à", "au", "avec", "qui", "que", "il", "elle", "je", "on", "me", "s'il", "sur", "dans", "chez", "mais", "car", "parce", "svp", "merci", "bonjour", "for", "with", "please"]);
const SIGLES_COMMUNS = new Set(["OK", "SAV", "TVA", "HT", "TTC", "RDV", "SVP", "PDF", "SMS"]);
const sansAccent = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
export function referencesCitees(phrases, marques = []) {
  const cles = marques.map(sansAccent);
  const out = [];
  for (const p of phrases) {
    const mots = String(p || "").replace(/[«»"]/g, " ").split(/\s+/).filter(Boolean);
    for (let i = 0; i < mots.length; i++) {
      const brut = mots[i].replace(/[.,;:!?]+$/, "");
      const estSigle = /^\p{Lu}{2,}$/u.test(brut) && !SIGLES_COMMUNS.has(brut);
      const estMarque = cles.includes(sansAccent(brut)) || (i + 1 < mots.length && cles.includes(sansAccent(brut + " " + mots[i + 1].replace(/[.,;:!?]+$/, ""))));
      if (!estSigle && !estMarque) continue;
      const garde = [brut];
      let fin = /[.,;:!?]$/.test(mots[i]);
      for (let j = i + 1; j < mots.length && garde.length < 4 && !fin; j++) {
        const w = mots[j].replace(/[.,;:!?]+$/, "");
        if (!w || MOTS_ARRET.has(sansAccent(w))) break;
        garde.push(w);
        fin = /[.,;:!?]$/.test(mots[j]);
      }
      const ref = garde.join(" ");
      if (!out.some((r) => sansAccent(r) === sansAccent(ref))) out.push(ref);
      i += garde.length - 1;
    }
  }
  return out;
}

export function noteDeTour({ nouveau, dialog = [], marques = [] }) {
  const phrase = String(nouveau || "").replace(/\s+/g, " ").trim();
  if (!phrase) return null;
  const agent = dialog.filter((l) => l && l.who === "Agent").map((l) => String(l.msg || ""));
  const derniere = agent[agent.length - 1] || "";
  // Pas « uniquement » : un client qui dicte son email en deux fois (une pause de plus d'une seconde) fait deux tours,
  // et le second morceau seul ne veut rien dire (relecture critique du 27/10).
  let note = `(SYSTEME : le message precedent du client reprend tout l'appel depuis le debut. Il vient seulement de dire : « ${phrase} ». Reponds a cette phrase ; si elle complete ce qu'il dictait juste avant (adresse, numero, nom), assemble les deux. Ne redemande pas ce qu'il a deja donne.`;
  if (parleDeLaVille(derniere) && !demandeDeRepeter(phrase)) {
    note += " Cette phrase repond a ta question sur la ville : c'est sa ville, note-la telle quelle meme si elle te semble etrange, ne la redemande pas, ne dis pas « c'est corrige », et passe a l'etape suivante.";
  }
  // Extension dite par le client (03/12/2026, tests Dany v21) : « lucas.bernard@free.fr » relu « free point com ».
  // Le code lit l'extension dans la phrase et la dit au modele, au lieu de compter sur sa recopie.
  const ext = extensionEmail(phrase);
  if (ext) note += ` Son adresse mail se termine par « point ${ext} » : tu repetes exactement « point ${ext} », jamais une autre extension.`;
  // « Oui, c'est ca » apres la relecture de l'email est une confirmation, pas une correction (« C'est corrige, merci. »).
  if (estRelectureEmail(derniere) && estOui(phrase)) note += " Cette phrase CONFIRME l'adresse relue : ne dis pas « c'est corrige », passe directement a la question suivante.";
  if (agent.some((m) => estRelectureEmail(m))) note += " Deja fait : l'adresse mail a deja ete relue au client, ne la relis plus et ne la redemande plus.";
  const clients = dialog.filter((l) => l && l.who === "Client").map((l) => String(l.msg || ""));
  const refs = referencesCitees([...clients, phrase], marques);
  if (refs.length) note += ` Marque ou reference dite par le client : ${refs.map((r) => `« ${r} »`).join(", ")}. Si tu reprends sa demande, tu redis ces mots exactement tels quels, meme s'ils te semblent etranges : jamais traduits, completes ni changes en mot courant.`;
  return `${note})`;
}
