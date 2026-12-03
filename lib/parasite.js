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
const CORRIGE = "c'est corrige, merci.";
const normCorrige = (t) => String(t).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").replace(/^\s+/, "");
export function peutEtreCorrige(texte) {
  const s = normCorrige(texte);
  return s.length === 0 || CORRIGE.startsWith(s) || CORRIGE.startsWith(s.trimEnd());
}
export function retirerCorrige(texte) {
  return String(texte).replace(/^\s*c['’`]est corrig[ée]e?\s*,?\s*(merci\s*)?[.!]?\s*/i, "");
}
