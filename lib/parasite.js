// REPONSE PARASITE (09/10/2026, banc de Dany relie a DaleVoz) : gpt-realtime rend parfois une reponse entiere reduite
// au nom d'un de ses canaux internes (« analysis »), deux fois de suite, et ElevenLabs la prononcait au telephone.
// Le pont retient le debut de chaque reponse tant qu'il peut encore devenir un de ces mots, et n'envoie jamais a la
// lecture une reponse qui n'est QUE ce mot (voir server.js, envoyerTexteLecture et terminerReponse).
export const PARASITES = ["analysis", "commentary", "final", "assistant"];
export const PARASITE_RE = new RegExp(`^(${PARASITES.join("|")})[.!]?$`, "i");

// Le debut d'une reponse peut-il encore devenir un mot parasite ? Un debut vide (espaces seulement) le peut encore :
// le relacher fermerait la retenue pour toute la reponse, et un « analysis » au morceau suivant serait dit.
export function peutEtreParasite(texte) {
  const s = String(texte).trim().toLowerCase().replace(/[.!]$/, "");
  return s.length === 0 || PARASITES.some((p) => p.startsWith(s));
}

// « C'EST CORRIGE » APRES UN OUI (03/12/2026, tests Dany v21 et v22) : apres la relecture de l'email, le client dit
// « Oui, c'est ça » et Dany repond « C'est corrigé, merci. », deux fois sur quatre, malgre la consigne et malgre la
// note de tour qui le lui interdisait. Quand la note a dit que la phrase du client CONFIRME l'adresse, le pont retient
// le debut de la reponse tant qu'il peut encore devenir cette phrase, puis la retire.
export const CORRIGE = "c'est corrige, merci.";
const normCorrige = (t) => String(t).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").replace(/^\s+/, "");
export function peutEtreCorrige(texte) {
  return peutEtrePhrase(texte, [CORRIGE]);
}
export function retirerCorrige(texte) {
  return String(texte).replace(/^\s*c['’`]est corrig[ée]e?\s*,?\s*(merci\s*)?[.!]?\s*/i, "");
}

// « JE TRANSMETS VOTRE MESSAGE A L'EQUIPE » UNE SEULE FOIS PAR APPEL (04/12/2026, tests Dany v23) : dite en lisant le
// numero puis redite dans la cloture, malgre la consigne « une seule fois dans tout l'appel ». Une fois dite, le pont
// retire toute redite en tete de reponse, comme « c'est corrige ».
export const TRANSMETS = "je transmets votre message a l'equipe.";
export const dejaTransmis = (texte) => /je transmets votre message [aà] l['’]équipe/i.test(String(texte));
// Phrases a retirer en tete de reponse : `phrases` est une liste de formes normalisees (sans accent, minuscules).
export function peutEtrePhrase(texte, phrases) {
  const s = normCorrige(texte);
  return s.length === 0 || phrases.some((p) => p.startsWith(s) || p.startsWith(s.trimEnd()));
}
export function retirerPhrases(texte, { corrige = false, transmets = false } = {}) {
  let t = String(texte);
  if (corrige) t = retirerCorrige(t);
  if (transmets) t = t.replace(/^\s*je transmets votre message [aà] l['’`]équipe\s*[.!,]?\s*/i, "");
  return t;
}
