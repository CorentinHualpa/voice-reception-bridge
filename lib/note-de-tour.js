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
import { dejaTransmis } from "./parasite.js";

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

// TRI DE L'APPEL DIT PAR LE CODE (04/12/2026, tests Dany v24, CERVEAU=eleven). Sous Eleven Realtime la voix sort du
// modele : le pont ne voit pas le texte avant qu'il soit dit, et seule la note de tour agit. Les consignes du prompt
// etaient justes et ignorees : mauvais numero (« C'est bien la pizzeria ? ») -> presentation de Motralec puis « Vous
// appelez pour quel sujet ? » ; demarcheur -> « nous ne travaillons pas avec des fournisseurs externes » invente, puis
// email et ville ; rendez-vous -> email et ville. Le code reconnait la situation et dit au modele quoi faire.
// La phrase du mauvais numero est lue dans les consignes (« Mauvais numéro ... (« Non, vous êtes chez Motralec. ») »).
export function phraseMauvaisNumero(instructions) {
  const m = String(instructions || "").match(/Mauvais num[ée]ro[^\n«]*«\s*([^»]+?)\s*»/i);
  return m ? m[1] : null;
}
const norm = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’`]/g, "'");
const ERREUR_RE = /\b(je me suis trompee?|on s'est trompe|mauvais numero|faux numero|pas le bon numero|wrong number)\b/;
const AUTRE_ENSEIGNE_RE = /\bc'?est (bien )?(la|le|l'|les|chez|un|une)\b|\bje suis bien (a|au|chez)\b/;
const DEMARCHAGE_RE = /\b(vous presenter|presenter (nos|notre)|nos offres|notre offre|nos services|nos solutions|proposer (nos|notre)|partenariat|je vous appelle de la part)\b/;
const CAS_C_RE = /\b(rendez-vous|rdv|facture|paiement|reglement|comptabilite|candidature|cv|stage|alternance|offre d'emploi)\b|\best-ce que \p{L}+ est (la|disponible)\b|\b(parler|joindre) (a |avec )?(?!un conseiller|quelqu'un|une personne|un humain|le standard)\p{L}/u;
const APPEL_MANQUE_RE = /\b(appel manque|vous m'avez appele|on m'a appele|j'ai eu un appel|vous avez essaye de me joindre)\b/;
const HUMAIN_RE = /\b(tout de suite|c'est urgent|urgence|un humain|une vraie personne|parler a quelqu'un|parler a un conseiller)\b/;
const REFUS_RE = /\b(non merci|je rappellerai|je vais rappeler|pas la peine|ca ira|laissez tomber|pas besoin)\b/;
const DEMANDE_EMAIL_RE = /adresse (e-)?mail|email address/;
const EMAIL_DIT_RE = /@|\barobase\b|\bat\b.*\bdot\b|\bpoint (com|fr|net|org)\b/;
const AU_REVOIR_RE = /\b(au revoir|bye|goodbye|bonne (journee|soiree))\b/;
const CLOTURE_RE = /remercie pour votre appel|va rapidement prendre contact|thank you for calling|will get back to you shortly/;
const ACQUIESCE_RE = /^(oui|ouais|d'accord|ok|okay|merci|tres bien|parfait|super|entendu|ca marche|yes|yeah|thanks|thank you|alright|great)( (oui|merci|beaucoup|bien|thanks|you|ok|d'accord))*$/;
const CAS_B_RE = /\b(devis|pompe|moteur|prix|tarif|reparation|commande|stock|panne|variateur|achat|reference)\b/;
const CAS_B_EN_RE = /\b(quote|pump|motor|price|repair|order|breakdown|drive)\b/;
// v27 (« ça fait trois fois que j'appelle et personne répond ») : classe en devis par « pompe » et « réparation », Dany a
// demandé email et ville, sans un mot d'excuse. Le prompt dit : nom et sujet, puis clôture.
const MECONTENT_RE = /\b(\w+ fois que j'appelle|j'appelle depuis|personne (ne )?(repond|decroche)|toujours pas|on devait me rappeler|on m'avait dit|on ne m'a jamais rappele|on m'a pas rappele|inadmissible|inacceptable|pas normal|scandaleux|j'en ai marre|ras le bol|pas serieux)\b/;
export function triAppel({ phrase, clients = [], agent = [], mauvaisNumero = null }) {
  const p = norm(phrase);
  const entreprise = mauvaisNumero ? norm((mauvaisNumero.match(/chez\s+([^.!,]+)/i) || [])[1] || "") : "";
  // « C'est bien le SAV ? », « c'est bien l'agence d'Herblay ? » sont pour nous : seul un autre commerce est une erreur.
  const autreEnseigne = agent.length <= 1 && AUTRE_ENSEIGNE_RE.test(p) && /\?/.test(phrase) && !(entreprise && p.includes(entreprise))
    && !CAS_B_RE.test(p) && !/\b(sav|service|agence|magasin|standard|conseiller|motralec)\b/.test(p);
  const dejaDit = mauvaisNumero && agent.some((m) => norm(m).includes(norm(mauvaisNumero).replace(/[.!]+$/, "")));
  // Apres la premiere reponse, une excuse ou un au revoir ne recoit plus la phrase du mauvais numero : la cloture courte.
  if (mauvaisNumero && ((ERREUR_RE.test(p) && agent.length > 1) || (dejaDit && /(pardon|desole|excusez|au revoir|merci|bonne)/.test(p)))) return "mauvais_numero_fin";
  if (mauvaisNumero && (ERREUR_RE.test(p) || autreEnseigne)) return "mauvais_numero";
  const tout = norm([...clients, phrase].join(" "));
  if (MECONTENT_RE.test(tout)) return "mecontent";
  if (CAS_B_RE.test(tout)) return null;
  // v26 : l'appel manque a recu une demande d'email (inventee ensuite) ; « c'est urgent » n'a pas eu l'heure de reouverture.
  if (APPEL_MANQUE_RE.test(tout)) return "appel_manque";
  if (HUMAIN_RE.test(tout)) return "humain";
  if (DEMARCHAGE_RE.test(tout)) return "demarchage";
  if (CAS_C_RE.test(tout)) return "cas_c";
  return null;
}

export function noteDeTour({ nouveau, dialog = [], marques = [], mauvaisNumero = null, reponseJour = null, numeroEn = null }) {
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
  // « Oui, c'est ca » apres une question : une confirmation, rien n'a ete corrige. La note interdisait « c'est corrige » et
  // Dany l'a dit quand meme (v24, 1 appel sur 2) : nommer la phrase interdite l'amorce. La note dit donc quoi dire.
  if (estOui(phrase) && /\?\s*$/.test(derniere.trim())) {
    note += estRelectureEmail(derniere)
      ? " Cette phrase CONFIRME l'adresse relue, rien n'a change : ta reponse commence exactement par « C'est noté, merci. » puis pose la question suivante."
      : " Cette phrase CONFIRME ce que tu viens de lui demander, rien n'a change : tu enchaines directement sur l'etape suivante.";
  }
  if (agent.some((m) => estRelectureEmail(m))) note += " Deja fait : l'adresse mail a deja ete relue au client, ne la relis plus et ne la redemande plus.";
  const clients = dialog.filter((l) => l && l.who === "Client").map((l) => String(l.msg || ""));
  // « Je transmets votre message a l'equipe » une seule fois par appel (v24 : dit en lisant le numero, redit a la cloture).
  if (agent.some((m) => dejaTransmis(m))) note += " Deja dit : « Je transmets votre message à l'équipe ». Tu ne le redis plus : ta cloture commence directement par le remerciement.";
  const tri = triAppel({ phrase, clients, agent, mauvaisNumero });
  if (tri === "mauvais_numero") note += ` Cette personne s'est trompee de numero : ta reponse est exactement « ${mauvaisNumero} », et rien d'autre (pas de presentation, aucune question). Quand elle s'excuse ou dit au revoir, tu dis seulement le remerciement de cloture.`;
  if (tri === "mauvais_numero_fin") note += " Cette personne s'est trompee de numero et s'en va : tu dis seulement le remerciement de cloture, sans redire ou elle a appele et sans aucune question.";
  // v25 : « Je transmets » dit en LISANT le numero (demarcheur, candidature), puis redit a la cloture (personne precise).
  // v28 : encore dit en lisant le numero 1 fois sur 2 quand la note nommait la phrase a eviter ; elle donne la phrase exacte.
  const lectureSansTransmets = agent.some((m) => dejaTransmis(m)) ? "" : " Quand tu lis son numero, ta reponse est seulement : « C'est noté. Un conseiller vous rappellera au [son numero, chiffre par chiffre]. C'est bien ça ? ». Apres sa confirmation, ta cloture commence par « Je transmets votre message à l'équipe. ».";
  if (tri === "demarchage") note += " C'est du demarchage commercial (Cas C) : tu ne dis rien de ce que l'entreprise accepte ou refuse, tu n'inventes aucune regle. Tu prends le message : prenom et nom, societe, motif en une phrase, puis tu LIS son numero de rappel et tu clotures. JAMAIS d'email ni de ville dans cet appel." + lectureSansTransmets;
  if (tri === "cas_c") note += " Ce n'est pas une demande commerciale (Cas C) : tu prends le message (prenom et nom, societe s'il en a une, motif en une phrase), puis tu LIS son numero de rappel et tu clotures. JAMAIS d'email ni de ville dans cet appel." + lectureSansTransmets;
  if (tri === "appel_manque") note += " Il rappelle un appel manque : tu prends seulement son prenom et son nom, puis tu LIS son numero de rappel et tu clotures. JAMAIS d'email ni de ville dans cet appel.";
  if (tri === "mecontent") {
    if (MECONTENT_RE.test(norm(phrase)) && !agent.some((m) => /\bexcuses?\b|desole/.test(norm(m)))) note += " Il est mecontent : ta reponse est exactement « Toutes nos excuses pour l'attente. Je note votre demande. Puis-je avoir votre prénom et votre nom, s'il vous plaît ? », rien d'autre (sans te justifier, sans reformuler sa demande).";
    // v34 : reprise libre de la demande, « une pompe en réparation qui devait être rappelée lundi » (1 fois sur 5).
    note += " Client mecontent : tu prends seulement son prenom et son nom, puis tu LIS son numero de rappel et tu clotures. JAMAIS d'email ni de ville dans cet appel." + lectureSansTransmets;
  }
  if (tri === "humain" && agent.length <= 1) note += " Il veut parler a quelqu'un tout de suite : ta reponse dit d'abord quand l'agence rouvre (ligne Reouverture ou Ouverture du contexte de l'appel), puis propose de noter sa demande pour qu'un conseiller le rappelle.";
  // v26 : « Non merci, je rappellerai demain. » -> « Je transmets votre message a l'equipe » alors qu'aucun message n'a ete pris.
  if (REFUS_RE.test(norm(phrase))) note += " Il ne laisse pas de message : tu clotures poliment avec le seul remerciement, sans « Je transmets » (aucun message n'a ete pris) et sans insister.";
  // v26 (appel manque, persona en decalage) : « Oui, c'est bien ça. » a la demande d'email, et Dany a epele une adresse inventee.
  if (DEMANDE_EMAIL_RE.test(norm(derniere)) && !EMAIL_DIT_RE.test(norm(phrase)) && !ext) note += " Sa phrase ne contient AUCUNE adresse mail : tu n'en epelles aucune et tu n'en inventes jamais. Tu passes a l'etape suivante sans la redemander.";
  // v26 (prix et stock) : « Je transmets cela a un conseiller... Très bien. Pourriez-vous... » des le premier tour.
  if (!tri && agent.length <= 1 && CAS_B_RE.test(norm(phrase))) note += " Premiere reponse a sa demande : une phrase qui la reprend (« Je note votre demande pour... »), puis la question de son prenom et de son nom. Ni « je transmets », ni « très bien » dans cette reponse.";
  // v30 : en anglais, « May I have your name and email address » demandes ensemble au premier tour (aucune note : les
  // mots du Cas B etaient seulement francais).
  if (!tri && CAS_B_EN_RE.test(norm(phrase)) && !agent.some((m) => /\bname\b/i.test(m))) note += " First answer to the request (in English): one sentence that restates it (« I note your request for... »), then ask ONLY for their first and last name. One question only: the email comes later.";
  // Au revoir du client (v25) : « Au revoir, bonne soirée. Au revoir, bonne soirée. » dit deux fois dans la meme reponse ;
  // au livreur, la cloture puis « Au revoir, bonne soiree » a la suite.
  const auRevoir = AU_REVOIR_RE.test(norm(phrase));
  const clotureDite = agent.some((m) => CLOTURE_RE.test(norm(m)));
  // v33 (anglais) : « Good evening. Goodbye, have a nice evening. » : l'au revoir est donne mot pour mot, avec le mot de
  // fin de la cloture deja dite (soiree ou journee, evening ou day).
  const cloture = agent.filter((m) => CLOTURE_RE.test(norm(m))).pop() || "";
  const finEn = (cloture.match(/have a (?:nice|great|good|lovely) (day|evening)/i) || [])[1];
  const finFr = (norm(cloture).match(/bonne (soiree|journee)/) || [])[1];
  const adieu = finEn ? `Goodbye, have a nice ${finEn.toLowerCase()}.` : finFr ? `Au revoir, bonne ${finFr === "soiree" ? "soirée" : "journée"}.` : null;
  const direAdieu = adieu ? `tu reponds exactement « ${adieu} »` : "tu reponds seulement « Au revoir », avec le mot de fin d'appel, UNE seule fois";
  if (auRevoir && tri !== "mauvais_numero" && tri !== "mauvais_numero_fin") {
    note += clotureDite
      ? ` Il te dit au revoir et ta cloture est deja dite : ${direAdieu}, rien d'autre.`
      : " Il te dit au revoir : tu dis ta phrase de cloture UNE seule fois, sans « au revoir » ni « bonne soirée » en plus.";
  }
  // v31 (client mecontent) : « Oui. » apres la cloture, et Dany a redit toute sa cloture puis « Au revoir, bonne soirée ».
  // Un simple acquiescement apres la cloture recoit le seul au revoir.
  const acquiesce = ACQUIESCE_RE.test(norm(phrase).replace(/[.,!;]/g, " ").replace(/\s+/g, " ").trim());
  if (clotureDite && !auRevoir && acquiesce) note += ` Ta cloture est deja dite et il ne fait qu'acquiescer : ${direAdieu}, rien d'autre. Tu ne redis ni ta cloture ni le remerciement.`;
  // Simple question d'information (v25, livreur : « Et vous ouvrez a quelle heure demain ? » -> l'heure, puis « Avez-vous
  // une autre question, ou souhaitez-vous qu'un conseiller vous rappelle ? »). La reponse s'arrete a la reponse.
  // « Oui, pardon. Vous êtes ouvert samedi ? » est une question (v26) : seul un « Pardon ? » nu demande de repeter.
  const repeter = /\b(english|anglais|repet\w*|pas compris|c'est bien ca|is that)\b/.test(norm(phrase)) || /^(euh\s*)?(pardon|comment|quoi)\s*\??$/.test(norm(phrase).replace(/[?.!]/g, "").trim());
  const question = /\?/.test(phrase.replace(/^\s*(euh,?\s*)?all[oô]\s*\?/i, "")) && !repeter;
  if (question && !tri && !auRevoir && !CAS_B_RE.test(norm([...clients, phrase].join(" ")))) {
    note += " C'est une simple question : tu y reponds, puis tu t'arretes la. Aucune question en plus (ni autre question, ni proposition de rappel ou de message) : s'il veut autre chose, il le dira.";
  }
  // v27 (personne precise, 2 appels sur 2) : au numero lu, le client donne le motif au lieu de confirmer ; Dany a relu
  // tout le numero une seconde fois. Il note la precision et redemande la confirmation sans relire.
  const numeroLu = /rappellera au|call you back (at|on)/.test(norm(derniere)) && /\?\s*$/.test(derniere.trim());
  const chiffres = /\d|\b(zero|un|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|treize|quatorze|quinze|seize|vingt|trente|quarante|cinquante|soixante)\b/;
  // v32 (mecontent, 2 appels sur 2) : « Non, pas d'email. Rappelez-moi. » au numero lu, et Dany a relu tout le numero :
  // le « non » portait sur l'email. Un refus d'email ne compte pas comme un « non » au numero.
  const sansRefusEmail = norm(phrase).replace(/\b(non,?\s*)?pas (d'|de |d )?(e-?)?mail\b|\b(no,?\s*)?no email\b/g, " ");
  if (numeroLu && !estOui(phrase) && !/\b(non|no|pas)\b/.test(sansRefusEmail) && !chiffres.test(norm(phrase)) && !auRevoir && !repeter && !REFUS_RE.test(norm(phrase))) {
    // v28 : 1 fois sur 2, le numero relu PUIS la question ; la reponse est donnee mot pour mot.
    note += " Il ajoute une precision au lieu de confirmer son numero : ta reponse est exactement « C'est noté. Et le numéro que je vous ai lu, c'est bien le bon ? », rien d'autre (SANS relire le numero).";
  }
  // v27 : « Vous êtes ouvert samedi ? » -> « fermée le samedi. Elle rouvre ce matin à huit heures. » La reponse pour le
  // jour demande est calculee par le pont (lib/reouverture.js, reponseJourDemande) et donnee toute faite.
  if (reponseJour) note += ` Il demande pour un jour precis : ta reponse est exactement « ${reponseJour} », rien d'autre (ni l'heure de reouverture d'aujourd'hui, ni « ce matin », ni question en plus).`;
  // v29 (appel en anglais) : « zero nine, thirty nine, twenty, fifty eight » alors que le contexte donnait chaque chiffre
  // seul (1 appel anglais sur 3). Dans un appel en anglais, la note redonne la phrase de lecture mot pour mot.
  const anglais = /\b(the|you|please|thank|yes|my|i'm|i need|english|is that)\b/i.test(phrase) || /\b(the|you|please|thank you|is that correct)\b/i.test(derniere);
  if (numeroEn && anglais && !agent.some((m) => /call you back (at|on)/i.test(m))) note += ` Call in English: when you read back the caller's number, you say exactly « An advisor will call you back at ${numeroEn}. Is that correct? », every digit on its own, never two digits joined into one number.`;
  const refs = referencesCitees([...clients, phrase], marques);
  if (refs.length) note += ` Marque ou reference dite par le client : ${refs.map((r) => `« ${r} »`).join(", ")}. Si tu reprends sa demande, tu redis ces mots exactement tels quels, meme s'ils te semblent etranges : jamais traduits, completes ni changes en mot courant.`;
  return `${note})`;
}
