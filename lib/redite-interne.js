// REDITE DANS UNE MEME REPONSE (04/12/2026, tests Dany v28, CERVEAU=eleven). Le modele dit parfois deux fois la meme phrase
// d'affilee dans une seule reponse : « Toute l'équipe de Motralec vous remercie pour votre appel. Très bonne journée. Toute
// l'équipe de Motralec vous remercie... » (v28, enregistrement), « Au revoir, bonne soirée. Au revoir, bonne soirée. » (v25),
// cloture ecrite deux fois (v26). La note de tour (« une seule fois ») n'y peut rien : c'est la meme reponse. Le texte arrive
// au fil de la voix (transcription en flux) : des que le debut d'une phrase reprend une phrase deja dite DANS CETTE
// reponse, le pont arrete la suite.
// Rend la position ou commence la redite dans `texte`, ou -1.
const mots = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
const MOTS_DEBUT = 5; // une phrase qui recommence par les 5 memes mots est une redite
export function debutRedite(texte) {
  const t = String(texte || "");
  const phrases = [];
  for (const m of t.matchAll(/[^.!?…]+(?:[.!?…]+|$)/g)) {
    const w = mots(m[0]);
    if (w.length) phrases.push({ pos: m.index + (m[0].length - m[0].trimStart().length), w, finie: /[.!?…]\s*$/.test(m[0]) });
  }
  for (let i = 1; i < phrases.length; i++) {
    const p = phrases[i];
    for (let j = 0; j < i; j++) {
      const q = phrases[j];
      // Meme debut sur 5 mots, ou phrase courte finie identique (« Au revoir, bonne soirée. » : 4 mots).
      const memeDebut = p.w.length >= MOTS_DEBUT && q.w.length >= MOTS_DEBUT && p.w.slice(0, MOTS_DEBUT).join(" ") === q.w.slice(0, MOTS_DEBUT).join(" ");
      const memePhrase = p.finie && p.w.length >= 3 && p.w.join(" ") === q.w.join(" ");
      // Phrase courte (3 ou 4 mots) : coupee des ses 2 premiers mots repris (« Au revoir, bonne soirée. Au revoir »).
      const courteReprise = q.w.length >= 3 && q.w.length < MOTS_DEBUT && p.w.length >= 2 && p.w.length <= q.w.length && q.w.slice(0, p.w.length).join(" ") === p.w.join(" ");
      if (memeDebut || memePhrase || courteReprise) return p.pos;
    }
  }
  return -1;
}
