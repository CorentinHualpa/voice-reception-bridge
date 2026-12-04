// FIL ECRIT EN FIN D'APPEL (04/12/2026, tests Dany v26) : le client coupe la cloture ; la place reservee a sa ligne reste
// vide un moment, la reponse coupee et la reponse suivante (meme texte) s'ecrivent de part et d'autre ; la place vide est
// retiree a l'ecriture, et la console affichait « Je transmets votre message... Très bonne soirée. Je transmets votre
// message... Très bonne soirée. » en une seule ligne. Deux lignes consecutives du meme interlocuteur dont l'une reprend
// l'autre n'en font plus qu'une (la plus longue) ; sinon elles restent telles quelles.
const norm = (s) => String(s || "").toLowerCase().replace(/[^0-9a-zà-ÿ@ ]/gi, " ").replace(/\s+/g, " ").trim();
export function lignesEcrites(dialog) {
  const out = [];
  for (const l of dialog || []) {
    const msg = String(l?.msg || "").trim();
    if (!msg) continue; // une place reservee a une transcription jamais arrivee reste vide
    const prec = out[out.length - 1];
    if (prec && prec.who === l.who) {
      const a = norm(prec.msg), b = norm(msg);
      if (a && b && (a.startsWith(b) || b.startsWith(a))) { if (msg.length > prec.msg.length) out[out.length - 1] = { ...l, msg }; continue; }
    }
    out.push({ ...l, msg });
  }
  return out;
}
