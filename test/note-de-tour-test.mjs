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
ok(!/CONFIRME l'adresse/.test(noteDeTour({ nouveau: "Oui.", dialog: [{ who: "Agent", msg: "Vous êtes dans quelle ville ?" }] })), "un oui hors relecture ne parle pas de l'adresse");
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

// 04/12/2026 : tri de l'appel et redites, dits par la note (seul canal qui agit sous CERVEAU=eleven).
import { phraseMauvaisNumero, triAppel } from "../lib/note-de-tour.js";
const consignes = "- Mauvais numéro ou annulation : tu dis où il est appelé, sans rien lui demander (« Non, vous êtes chez Motralec. »), et tu t'arrêtes là.";
const mn = phraseMauvaisNumero(consignes);
egal(mn, "Non, vous êtes chez Motralec.", "phrase du mauvais numero lue dans les consignes");
ok(phraseMauvaisNumero("rien") === null, "pas de phrase sans consigne");
const accueil = [{ who: "Agent", msg: "Bonjour, bienvenue chez Motralec. Je suis Dany. Vous appelez pour quel sujet?" }];
const tri = (phrase, clients = [], agent = accueil) => triAppel({ phrase, clients, agent: agent.map((l) => l.msg), mauvaisNumero: mn });
egal(tri("Allô ? C'est bien la pizzeria ?"), "mauvais_numero", "« C'est bien la pizzeria ? » = mauvais numero");
egal(tri("Ah pardon, je me suis trompée de numéro."), "mauvais_numero", "« je me suis trompee » = mauvais numero");
egal(tri("Allô, c'est bien Motralec ?"), null, "« c'est bien Motralec ? » = bon numero");
egal(tri("C'est bien le SAV ?"), null, "« c'est bien le SAV ? » = bon numero");
egal(tri("C'est bien l'agence d'Herblay ?"), null, "« l'agence d'Herblay ? » = bon numero");
egal(tri("C'est bien le magasin de pompes ?"), null, "une question sur nos produits = bon numero");
egal(tri("Bonjour, Julie de la société Énergie Plus. Je voudrais vous présenter nos offres d'électricité pour les professionnels."), "demarchage", "offres d'electricite = demarchage");
egal(tri("Julie Martin.", ["Je voudrais vous présenter nos offres."]), "demarchage", "le demarchage reste dit aux tours suivants");
egal(tri("C'est pour notre rendez-vous de la semaine prochaine.", ["C'est Sophie Lambert de la société Hydrotech."]), "cas_c", "rendez-vous = Cas C");
egal(tri("Je voudrais parler à Damien, s'il vous plaît."), "cas_c", "personne precise = Cas C");
egal(tri("C'est au sujet d'une facture qui n'a pas été réglée."), "cas_c", "facture = Cas C");
egal(tri("Je voudrais parler à un conseiller pour un devis."), null, "un conseiller pour un devis = Cas B");
egal(tri("J'ai une facture pour une pompe en panne, il me faut une réparation."), null, "un besoin materiel l'emporte sur la facture");
egal(tri("Jean Moreau.", ["je cherche une pompe KSB et Alim"]), null, "un lead ne recoit aucune note de tri");
const noteMn = noteDeTour({ nouveau: "Allô ? C'est bien la pizzeria ?", dialog: accueil, mauvaisNumero: mn });
ok(/exactement « Non, vous êtes chez Motralec\. »/.test(noteMn) && /aucune question/.test(noteMn), "la note du mauvais numero donne la phrase exacte");
const noteDem = noteDeTour({ nouveau: "Bonjour, je voudrais vous présenter nos offres d'électricité.", dialog: accueil, mauvaisNumero: mn });
ok(/demarchage/.test(noteDem) && /JAMAIS d'email ni de ville/.test(noteDem) && /n'inventes aucune regle/.test(noteDem), "la note du demarchage interdit email, ville et regle inventee");
const filTransmis = [...accueil, { who: "Client", msg: "Je voudrais parler à Damien." }, { who: "Agent", msg: "Je transmets votre message à l'équipe. Un conseiller vous rappellera au zéro six. C'est bien ça ?" }];
ok(/Deja dit : « Je transmets/.test(noteDeTour({ nouveau: "Oui.", dialog: filTransmis })), "« Je transmets » deja dit : la note interdit la redite");
ok(!/Deja dit/.test(noteDeTour({ nouveau: "Oui.", dialog: accueil })), "pas de « deja dit » tant que la phrase n'a pas ete dite");
const noteOuiMail = noteDeTour({ nouveau: "Oui, c'est ça.", dialog: filRelu });
ok(/commence exactement par « C'est noté, merci\. »/.test(noteOuiMail) && !/corrige/i.test(noteOuiMail), "oui apres la relecture : la note dit quoi dire et ne nomme plus « c'est corrige »");
ok(/CONFIRME ce que tu viens/.test(noteDeTour({ nouveau: "Oui, c'est bien ça.", dialog: [{ who: "Agent", msg: "Un conseiller vous rappellera au zéro six, douze. C'est bien ça?" }] })), "oui apres la lecture du numero = confirmation");
ok(!/CONFIRME/.test(noteDeTour({ nouveau: "Oui.", dialog: [{ who: "Agent", msg: "Je note votre demande." }] })), "oui apres une phrase sans question : rien");
console.log(`\n${n} verifications passees (avec le tri du 04/12)`);
const apresMn = [...accueil, { who: "Client", msg: "Allô ? C'est bien la pizzeria ?" }, { who: "Agent", msg: "Non, vous êtes chez Motralec." }];
egal(tri("Ah pardon, je me suis trompée. Au revoir.", ["Allô ? C'est bien la pizzeria ?"], apresMn), "mauvais_numero_fin", "l'excuse apres « Non, vous etes chez Motralec » = cloture courte");
egal(tri("Ah pardon, je me suis trompée. Au revoir.", ["Allô ? C'est bien la pizzeria ?"], [...accueil, { who: "Agent", msg: "Non, ici c'est Motralec, une entreprise de distribution. Vous appelez pour quel sujet?" }]), "mauvais_numero_fin", "l'excuse apres une autre reponse = cloture courte aussi");
ok(!/exactement « Non/.test(noteDeTour({ nouveau: "Ah pardon, je me suis trompée. Au revoir.", dialog: [...apresMn, { who: "Client", msg: "x" }].slice(0, 3), mauvaisNumero: mn })), "la cloture ne redit pas la phrase du mauvais numero");
console.log(`\n${n} verifications passees (avec la fin du mauvais numero)`);

// 04/12/2026 (v25) : au revoir, simple question, place de « Je transmets ».
const cloture = { who: "Agent", msg: "Toute l'équipe de Motralec vous remercie pour votre appel. Un conseiller va rapidement prendre contact avec vous. Très bonne soirée." };
ok(/deja dite : tu reponds exactement « Au revoir, bonne soirée\. »/.test(noteDeTour({ nouveau: "Merci, au revoir.", dialog: [...accueil, cloture] })), "au revoir apres la cloture : un seul « Au revoir »");
ok(/cloture UNE seule fois, sans « au revoir »/.test(noteDeTour({ nouveau: "Merci, au revoir.", dialog: [...accueil, { who: "Agent", msg: "Nous ouvrons à huit heures." }] })), "au revoir avant la cloture : la cloture seule");
ok(!/au revoir/i.test(noteDeTour({ nouveau: "Argenteuil.", dialog: accueil }).replace(/« Argenteuil\. »/, "")), "pas de note d'au revoir sans au revoir");
const livreur = [...accueil, { who: "Client", msg: "Bonjour, je suis livreur. J'ai une palette pour vous. Il y a quelqu'un ?" }, { who: "Agent", msg: "Il est trois heures, l'agence est fermée." }];
ok(/simple question : tu y reponds, puis tu t'arretes/.test(noteDeTour({ nouveau: "Ah d'accord. Et vous ouvrez à quelle heure demain ?", dialog: livreur })), "question du livreur : reponse seule, sans question en plus");
ok(!/simple question/.test(noteDeTour({ nouveau: "Allô ? Oui, bonjour. J'ai eu un appel manqué de ce numéro.", dialog: accueil })), "« Allô ? » seul n'est pas une question");
ok(!/simple question/.test(noteDeTour({ nouveau: "Hello, can you say that in English, please ?", dialog: accueil })), "demande d'anglais : pas la note de question simple");
ok(!/simple question/.test(noteDeTour({ nouveau: "Vous avez des pompes Grundfos en stock ?", dialog: accueil })), "question de stock (Cas B) : pas la note de question simple");
ok(!/simple question/.test(noteDeTour({ nouveau: "Est-ce que Damien est là ?", dialog: accueil })) && tri("Est-ce que Damien est là ?") === "cas_c", "« Damien est la ? » = Cas C, pas une simple question");
const noteCand = noteDeTour({ nouveau: "Kevin Petit.", dialog: [...accueil, { who: "Client", msg: "J'appelle pour une candidature." }] });
ok(/ta reponse est seulement : « C'est noté\. Un conseiller vous rappellera au/.test(noteCand) && /ta cloture commence par « Je transmets/.test(noteCand), "Cas C : la lecture du numero ne commence pas par « Je transmets »");
ok(!/Ta lecture du numero/.test(noteDeTour({ nouveau: "Oui, c'est ça.", dialog: [...accueil, { who: "Client", msg: "J'appelle pour une candidature." }, { who: "Agent", msg: "Je transmets votre message à l'équipe. Un conseiller vous rappellera au zéro six. C'est bien ça ?" }] })), "deja transmis : plus de consigne de lecture");
console.log(`\n${n} verifications passees (avec le lot v25)`);

// v26 : appel manque, urgence, refus, email non donne, premier tour d'un Cas B, « pardon » dans une vraie question.
egal(tri("Allô ? Oui, bonjour. J'ai eu un appel manqué de ce numéro."), "appel_manque", "appel manque reconnu");
ok(/appel manque : tu prends seulement son prenom et son nom/.test(noteDeTour({ nouveau: "Marc Dubois.", dialog: [...accueil, { who: "Client", msg: "J'ai eu un appel manqué de ce numéro." }] })), "appel manque : ni email ni ville");
egal(tri("Je veux parler à quelqu'un tout de suite, c'est urgent."), "humain", "urgence reconnue");
ok(/dit d'abord quand l'agence rouvre/.test(noteDeTour({ nouveau: "Je veux parler à quelqu'un tout de suite, c'est urgent.", dialog: accueil })), "urgence : l'heure de reouverture d'abord");
ok(/sans « Je transmets »/.test(noteDeTour({ nouveau: "Non merci, je rappellerai demain.", dialog: [...accueil, { who: "Agent", msg: "Je peux noter votre demande ?" }] })), "refus : pas de « Je transmets »");
const demandeMail = [...accueil, { who: "Agent", msg: "Quelle est votre adresse mail pour que le conseiller puisse vous écrire, s'il vous plaît?" }];
ok(/AUCUNE adresse mail/.test(noteDeTour({ nouveau: "Oui, c'est bien ça.", dialog: demandeMail })), "email demande, rien donne : aucune adresse inventee");
ok(!/AUCUNE adresse mail/.test(noteDeTour({ nouveau: "jean.moreau@orange.fr.", dialog: demandeMail })), "email donne : pas de note");
ok(!/AUCUNE adresse mail/.test(noteDeTour({ nouveau: "jean point moreau arobase orange point fr", dialog: demandeMail })), "email dicte en mots : pas de note");
ok(/Ni « je transmets », ni « très bien »/.test(noteDeTour({ nouveau: "Bonjour, est-ce que vous avez en stock un moteur Leroy-Somer de 4 kW et il coûte combien ?", dialog: accueil })), "premier tour d'un Cas B : reprise puis nom, sans « je transmets »");
const hesitant = [...accueil, { who: "Client", msg: "Euh, allô ?" }, { who: "Agent", msg: "Oui, je vous écoute." }];
ok(/simple question/.test(noteDeTour({ nouveau: "Oui, pardon. Vous êtes ouvert samedi ?", dialog: hesitant })), "« Oui, pardon. Vous etes ouvert samedi ? » = simple question");
ok(!/simple question/.test(noteDeTour({ nouveau: "Pardon ?", dialog: hesitant })), "« Pardon ? » nu = demande de repeter");
ok(!/simple question/.test(noteDeTour({ nouveau: "Euh, allô ?", dialog: accueil })), "« Euh, allô ? » n'est pas une question");
console.log(`\n${n} verifications passees (avec le lot v26)`);
// v27
const mecontent = "Bonjour, ça fait trois fois que j'appelle et personne répond. Ma pompe est toujours en réparation chez vous. On devait me rappeler lundi.";
egal(tri(mecontent), "mecontent", "mecontent reconnu malgre « pompe » et « réparation »");
const nM = noteDeTour({ nouveau: mecontent, dialog: accueil });
ok(/exactement « Toutes nos excuses pour l'attente\. Je note votre demande\. Puis-je avoir votre prénom et votre nom/.test(nM) && /JAMAIS d'email ni de ville/.test(nM), "mecontent : excuse d'abord, ni email ni ville");
ok(!/Toutes nos excuses/.test(noteDeTour({ nouveau: "Paul Girard.", dialog: [...accueil, { who: "Client", msg: mecontent }, { who: "Agent", msg: "Toutes nos excuses pour l'attente. Puis-je avoir votre nom ?" }] })), "excuse dite une fois");
egal(tri("Bonjour, c'est pour un devis de réparation de moteur."), null, "devis : pas mecontent");
const lu = [...accueil, { who: "Client", msg: "Je voudrais parler à Damien." }, { who: "Agent", msg: "C'est noté, madame Lambert. Un conseiller vous rappellera au zéro neuf, trente-neuf, vingt, cinquante-huit, soixante-sept. C'est bien ça?" }];
ok(/SANS relire le numero/.test(noteDeTour({ nouveau: "C'est pour notre rendez-vous de la semaine prochaine.", dialog: lu })), "motif donne au numero lu : pas de seconde lecture");
ok(!/SANS relire/.test(noteDeTour({ nouveau: "Oui, c'est ça. Merci.", dialog: lu })), "oui au numero : pas de note");
ok(!/SANS relire/.test(noteDeTour({ nouveau: "Non, c'est le zéro six douze.", dialog: lu })), "numero corrige : pas de note");
ok(/exactement « Le samedi, l'agence est fermée/.test(noteDeTour({ nouveau: "Vous êtes ouvert samedi ?", dialog: accueil, reponseJour: "Le samedi, l'agence est fermée." })), "jour demande : phrase calculee donnee telle quelle");
console.log(`\n${n} verifications passees (avec le lot v27)`);
// v29 : numero relu par paires en anglais
const en = "zero, nine, three, nine, two, zero, five, eight, six, seven";
const villeEn = [{ who: "Agent", msg: "Hello" }, { who: "Agent", msg: "Thank you. Which city are you in, please?" }];
ok(new RegExp(`call you back at ${en}\. Is that correct\?`).test(noteDeTour({ nouveau: "Paris.", dialog: villeEn, numeroEn: en })), "appel anglais : la lecture du numero donnee mot pour mot");
ok(!/Call in English/.test(noteDeTour({ nouveau: "Pontoise.", dialog: [...accueil, { who: "Agent", msg: "Vous êtes dans quelle ville, s'il vous plaît?" }], numeroEn: en })), "appel francais : rien");
ok(!/Call in English/.test(noteDeTour({ nouveau: "Yes.", dialog: [...villeEn, { who: "Agent", msg: `An advisor will call you back at ${en}. Is that correct?` }], numeroEn: en })), "numero deja lu : rien");
console.log(`\n${n} verifications passees (avec le lot v29)`);
// v30 : anglais, cloture libre reconnue, premier tour du Cas B
const clotEn = [...villeEn, { who: "Agent", msg: "Thank you, John. An advisor will get back to you shortly regarding your request for a circulating pump. Have a nice evening." }];
ok(/ta cloture est deja dite/.test(noteDeTour({ nouveau: "Thank you. Bye.", dialog: clotEn })), "cloture anglaise libre reconnue : pas de seconde cloture");
ok(/ask ONLY for their first and last name/.test(noteDeTour({ nouveau: "I need a quote for a circulating pump for a hotel.", dialog: [{ who: "Agent", msg: "Hello" }, { who: "Agent", msg: "No one is available. What are you calling about?" }] })), "anglais, premier tour Cas B : le nom seul");
ok(!/ask ONLY/.test(noteDeTour({ nouveau: "John Smith.", dialog: [{ who: "Client", msg: "I need a quote for a pump." }, { who: "Agent", msg: "Could I have your first and last name, please?" }] })), "nom deja demande : rien");
console.log(`\n${n} verifications passees (avec le lot v30)`);
// v31 : « Oui. » apres la cloture -> cloture redite en entier
const clotFr = [{ who: "Agent", msg: "Bonjour" }, { who: "Agent", msg: "Je transmets votre message à l'équipe. Toute l'équipe de Motralec vous remercie pour votre appel. Très bonne soirée." }];
ok(/il ne fait qu'acquiescer/.test(noteDeTour({ nouveau: "Oui.", dialog: clotFr })), "oui apres la cloture : le seul au revoir");
ok(/il ne fait qu'acquiescer/.test(noteDeTour({ nouveau: "D'accord, merci beaucoup.", dialog: clotFr })), "d'accord merci apres la cloture : le seul au revoir");
ok(/il ne fait qu'acquiescer/.test(noteDeTour({ nouveau: "Okay, thanks.", dialog: clotEn })), "okay thanks apres la cloture anglaise");
ok(!/il ne fait qu'acquiescer/.test(noteDeTour({ nouveau: "Oui, attendez, j'ai oublié de vous dire un truc.", dialog: clotFr })), "nouvelle demande apres la cloture : rien");
ok(!/il ne fait qu'acquiescer/.test(noteDeTour({ nouveau: "Oui.", dialog: [{ who: "Agent", msg: "Bonjour" }, { who: "Agent", msg: "C'est bien ça?" }] })), "oui avant la cloture : rien");
console.log(`\n${n} verifications passees (avec le lot v31)`);
// v32 : « Non, pas d'email. Rappelez-moi. » au numero lu -> numero relu en entier
const luV32 = [{ who: "Agent", msg: "Bonjour" }, { who: "Agent", msg: "C'est noté. Un conseiller vous rappellera au zéro neuf, trente-neuf, vingt, cinquante-huit, soixante-sept. C'est bien ça ?" }];
ok(/SANS relire le numero/.test(noteDeTour({ nouveau: "Non, pas d'email. Rappelez-moi.", dialog: luV32 })), "refus d'email au numero luV32 : pas de seconde lecture");
ok(!/SANS relire le numero/.test(noteDeTour({ nouveau: "Non, c'est pas le bon.", dialog: luV32 })), "vrai non au numero : rien");
ok(!/SANS relire le numero/.test(noteDeTour({ nouveau: "Non.", dialog: luV32 })), "non seul : rien");
console.log(`\n${n} verifications passees (avec le lot v32)`);
// v33 : « Good evening. Goodbye, have a nice evening. » -> l'au revoir donne mot pour mot
const clotEnSoir = [...villeEn, { who: "Agent", msg: "Thank you for calling Motralec. An advisor will get back to you shortly. Have a nice evening." }];
ok(/exactement « Goodbye, have a nice evening\. »/.test(noteDeTour({ nouveau: "Thank you. Bye.", dialog: clotEnSoir })), "au revoir anglais mot pour mot, soir");
ok(/exactement « Au revoir, bonne soirée\. »/.test(noteDeTour({ nouveau: "Merci, au revoir.", dialog: clotFr })), "au revoir francais mot pour mot, soir");
ok(/exactement « Au revoir, bonne journée\. »/.test(noteDeTour({ nouveau: "Oui.", dialog: [{ who: "Agent", msg: "Bonjour" }, { who: "Agent", msg: "Toute l'équipe de Motralec vous remercie pour votre appel. Très bonne journée." }] })), "acquiescement, journee");
console.log(`\n${n} verifications passees (avec le lot v33)`);
