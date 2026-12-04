// Numero de l'appelant, tel que l'agent doit le relire a voix (Dany, Motralec, 03/12/2026).
// Avant : un seul texte, en mots francais groupes par deux, impose « mot pour mot ». Un appel en anglais entendait
// « thirty-four, soixante-et-un, zero deux » (vocal 18 de Damien), et un numero etranger (+34 610 29 71 73) etait
// decoupe comme un numero francais (« 34 61 02 97 17 3 »), impossible a reconnaitre.
// Maintenant : un numero francais garde la lecture par paires en francais ; l'anglais lit chiffre par chiffre ;
// un numero etranger se lit chiffre par chiffre dans les deux langues, precede de « plus ».
const CHIFFRES_FR = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf"];
const CHIFFRES_EN = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/**
 * @param {string} e164 numero de l'appelant (+33612345678, +34610297173...)
 * @param {(fr: string) => string} paireFr lecture francaise par paires d'un numero francais (0612345678)
 * @returns {{ affiche: string, fr: string, en: string, etranger: boolean } | null}
 */
export function lectureNumero(e164, paireFr) {
  const brut = String(e164 || "").replace(/[\s.()-]/g, "");
  if (!/^\+?\d{6,15}$/.test(brut)) return null;
  const fr = brut.match(/^\+33(\d{9})$/) || brut.match(/^0(\d{9})$/);
  if (fr) {
    const national = "0" + fr[1];
    // Anglais : chaque chiffre seul. Par paires (« two zero, five eight »), le modele les reunissait en nombres
    // (« twenty, fifty-eight ») une fois sur deux (tests du 03/12/2026, nuit).
    return { affiche: national.replace(/(\d{2})(?=\d)/g, "$1 "), fr: paireFr(national), en: national.split("").map((c) => CHIFFRES_EN[c]).join(", "), etranger: false };
  }
  const chiffres = brut.replace(/^\+/, "");
  return {
    affiche: "+" + chiffres,
    fr: "plus, " + chiffres.split("").map((c) => CHIFFRES_FR[c]).join(", "),
    en: "plus, " + chiffres.split("").map((c) => CHIFFRES_EN[c]).join(", "),
    etranger: true,
  };
}

// Consigne du contexte de l'appel : les deux lectures, chacune mot pour mot, selon la langue de l'appel.
export function consigneNumero(l) {
  if (!l) return "";
  return `Le client appelle depuis le numéro ${l.affiche}${l.etranger ? " (un numéro étranger)" : ""}. C'est son numéro de rappel par défaut, tu le connais déjà. Quand tu le lui relis à voix, tu prononces EXACTEMENT l'une de ces deux versions, mot pour mot, sans le recalculer ni changer un seul groupe, selon la langue de l'appel : en français « ${l.fr} » ; en anglais « ${l.en} », chaque chiffre seul, jamais deux chiffres réunis en un nombre (jamais « twenty », « fifty-eight »). Jamais un mélange des deux langues.`;
}
