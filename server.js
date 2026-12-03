// voice-reception-bridge
// Pont entre Twilio Media Streams (G.711 mu-law 8kHz) et xAI Grok Voice (PCM16).
// Un appel entrant Twilio -> <Connect><Stream> vers /twilio -> ce serveur ponte l'audio
// vers Grok Voice, capte le transcript, et POST un recap a n8n a la fin de l'appel.
//
// Variables d'environnement (voir .env.example) :
//   XAI_API_KEY        cle xAI (jamais en clair dans le code)
//   GROK_MODEL         defaut grok-voice-latest
//   GROK_VOICE         eve | ara | rex | sal | leo  (defaut eve)
//   GROK_RATE          rate PCM16 declare a Grok. 8000 = pas de resampling (a tester en 1er).
//   AGENT_LANG         fr | es | en  (defaut fr)
//   AGENT_NAME         nom de l'agent (defaut Dany)
//   BUSINESS_NAME      nom du commerce
//   BUSINESS_DESC      description courte (pour cadrer l'agent)
//   N8N_RECAP_URL      webhook n8n qui fait extraction + format + mail
//   RECAP_EXCLURE      numeros appelants de test (E.164, virgules) : leurs appels n'envoient pas de recap
//   RECAP_APPEL_EN_ABSENCE  "1" : un appel sans parole part aussi au recap (sans_parole, duree_s) ; Dany
//   EVITER_FIN_SUR_QUESTION  "0" retire la consigne « ne finis jamais sur une question » (defaut : posee)
//   PROMPT_FILE        fichier du prompt (si RECEPTION_PROMPT absent). {{CARTE}} y est remplace par la carte.
//   CLOSING_REGEX      phrase de cloture qui arme le raccrochage (defaut "remercie pour votre appel")
//   AGENT_TOOLS        "pizzeria" active les outils de prise de commande (voir lib/pizzeria.js)
//   MENU_FILE, DATA_FILE, CAPACITE_PAR_QUART, RESERVE_PAR_QUART, DELAI_MIN_MINUTES,
//   MAX_PIZZAS, SERVICES, TIME_ZONE   reglages du profil pizzeria
//   TRANSFERT_NUMERO   REPLI d'un pont sans Dale Voz : numero vers lequel l'agent bascule l'appel (lib/transfert.js).
//                      Un agent Dale Voz porte le sien dans son onglet Telephone (settings.telephone.transfert).
//   TRANSFERT_NOM      prenom annonce au client (« Je vous passe Lorenzo »), meme repli
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN   identifiants du compte, pour basculer un appel quand le numero
//                      n'est pas rattache a Dale Voz (qui les donne sinon, par numero)
//   PORT               injecte par Railway
//   Parades aux pics de Grok (une reponse sur cinq met 2,7 a 3,7 s avant son premier son) :
//   HEDGE_APRES_MS     seconde session Grok a qui on demande la meme reponse quand la premiere reste muette
//                      apres N ms (0 = coupee, valeur de travail 1000). Voir lib/doublure.js.
//   AMBIANCE           fond sonore CONTINU : nom d'un preset, chemin d'un WAV, URL d'un WAV, ou "off"
//   AMBIANCE_RATIO_VOIX  niveau du fond pendant que l'agent parle, en fraction du niveau des blancs (0,55)
//   AMBIANCE_GAIN      volume du fond, 0,06 par defaut (assez bas pour ne pas passer le seuil de detection)
//   REDITE_ATTENTE_MS  battement laisse a la transcription avant de jeter une reponse qui n'a rien de neuf a
//                      dire (600 par defaut, 0 desactive la garde)

import http from "http";
import fs from "fs";
import { WebSocketServer, WebSocket } from "ws";
import { ulaw8kToPcm16, pcm16ToUlaw8k, ulawDecodeSample, ulawEncodeSample } from "./lib/audio.js";
import { creerAmbiance, listerAmbiances, telechargerWav } from "./lib/ambiance.js";
import { creerDoublure } from "./lib/doublure.js";
import { jetonEleven, urlRealtimeEleven, sansBalisesEleven, creerPartNouvelle } from "./lib/eleven-realtime.js";
import { PARASITE_RE, peutEtreParasite } from "./lib/parasite.js";
import { estRelecture, estQuestionEmail, partSure, parleDeLaVille } from "./lib/relecture.js";
import { configLectureEleven, creerLectureEleven } from "./lib/lecture-eleven.js";
import { envLectureDeLAppel, moteurDeLAppel } from "./lib/moteur-appel.js";
import { saluerSelonHeure } from "./lib/accueil.js";
import { creerGardeCredits, lireSolde } from "./lib/garde-credits.js";
import { creerFinDeTour } from "./lib/fin-de-tour.mjs";
import { OUTILS_DE_COMMANDE, consigneClotureCommande, createPizzeria } from "./lib/pizzeria.js";
import {
  chargerSession,
  ouvrirAppel,
  dalevozActif,
  demandeReconfiguration,
  ecrireCommandeRestaurant,
  ecrireRappelRestaurant,
  enregistrerAppel,
  executerOutil,
  lireRestaurant,
  pousserCarteRestaurant,
  resoudreNumero,
  signatureTwilioValide,
  OUTILS_RDV,
} from "./lib/dalevoz.js";
import {
  basculerAppel,
  creerRegistreTransferts,
  etatAppelTwilio,
  issueTransfert,
  texteARappeler,
  numeroE164,
  outilTransfert,
  phraseAnnonceAppelant,
  phraseReprise,
  reglageTransfert,
  twimlAnnonce,
  twimlApresTransfert,
  twimlReponseAnnonce,
  twimlTransfert,
} from "./lib/transfert.js";

const PORT = process.env.PORT || 8080;
const XAI_API_KEY = process.env.XAI_API_KEY;
const GROK_MODEL = process.env.GROK_MODEL || "grok-voice-latest";
// GROK_MODEL_IMPOSE (17/10/2026, Dany) : le modele que DaleVoz sert passe d'habitude avant GROK_MODEL, et son catalogue
// ne propose que `grok-voice-latest` (= 3.0 depuis le 14/10). Au banc, la 2.0 repond ~150 ms plus vite a la mediane et
// a un p90 plus bas : cette variable l'impose sur un service, DaleVoz ou non. Vide = comportement d'avant.
const GROK_MODEL_IMPOSE = (process.env.GROK_MODEL_IMPOSE || "").trim();
const GROK_VOICE = process.env.GROK_VOICE || "eve";
const GROK_RATE = Number(process.env.GROK_RATE || 8000);
const GROK_SPEED = Number(process.env.GROK_SPEED || 1.0);          // vitesse de parole (0.7..1.5)
const GROK_VAD_THRESHOLD = Number(process.env.GROK_VAD_THRESHOLD || 0.6); // reactivite VAD (0.1..0.9 ; plus bas = plus sensible)
const GROK_REASONING = process.env.GROK_REASONING || "high";       // "high" = profond, "none" = rapide
const AGENT_LANG = process.env.AGENT_LANG || "fr";
const AGENT_LANG_SERVICE = AGENT_LANG; // chaque appel la remplace par la langue de la session de son agent
const AGENT_NAME = process.env.AGENT_NAME || "Dany";
const BUSINESS_NAME = process.env.BUSINESS_NAME || "l'entreprise";
const BUSINESS_DESC = process.env.BUSINESS_DESC || "";
const N8N_RECAP_URL = process.env.N8N_RECAP_URL || "";
const ADMIN_KEY = process.env.ADMIN_KEY || ""; // protege le tableau de bord /admin
const CLOSING_RE = new RegExp(process.env.CLOSING_REGEX || "remercie pour votre appel", "i");
// AU REVOIR APRES LA CLOTURE (Motralec, appel du 03/10/2026) : la cloture dite, l'appelante a repondu « Merci »,
// l'agent a dit au revoir, puis elle a parle a quelqu'un d'autre dans la piece. Le silence de 8 s qui arme le
// raccrochage n'est jamais venu, et l'agent lui a repondu (« Avez-vous une autre question… »). Desormais, une
// reponse qui suit une cloture deja dite ET une prise de parole du client, et qui dit au revoir sans rien
// demander, raccroche des qu'elle a ete jouee. AU_REVOIR_REGEX remplace la liste des formules d'au revoir.
const AU_REVOIR_RE = new RegExp(process.env.AU_REVOIR_REGEX || "au revoir|[àa] bient[ôo]t|bonne nuit|bon (apr[èe]s-midi|week-end|weekend)|(bonne|belle|excellente) (fin de )?(journ[ée]e|soir[ée]e|semaine|week-end)|adi[oó]s|hasta (luego|pronto)|good ?bye|have a (nice|great|good|lovely) (day|evening|weekend)", "i");
// Formules d'au revoir de Chiara en plus des vôtres : « à tout à l'heure », « grazie mille », « merci pour votre commande ».
const AU_REVOIR_ETENDU_RE = new RegExp(AU_REVOIR_RE.source + "|à tout à l'heure|a tout a l'heure|[àa] tr[èe]s vite|[àa] tout de suite|grazie|ciao|bonne (soir[ée]e|journ[ée]e|fin de journ[ée]e)|merci pour votre (commande|appel)", "i");
// Numeros de test (Dany, 17/09/2026) : couper tout le recap pendant une recette ferait perdre les vrais appels du
// moment ; seuls les numeros listes ici (E.164, separes par des virgules) n'en envoient pas.
const RECAP_EXCLURE = new Set((process.env.RECAP_EXCLURE || "").split(",").map((n) => n.replace(/[^\d+]/g, "")).filter(Boolean));
// Tout appel doit laisser une trace chez Motralec (demande de Damien, 24/09/2026) : celui qui raccroche sans parler
// part aussi, en « appel en absence ». Coupe par defaut : Palazzo n'en veut pas.
const RECAP_APPEL_EN_ABSENCE = process.env.RECAP_APPEL_EN_ABSENCE === "1";
// La voix de Grok avalait la fin des questions (Palazzo, voix feminines) ; avec la voix leo de Dany, jamais, et une
// confirmation d'email suivie de « Je vous écoute. » sonne faux. Posee par defaut, EVITER_FIN_SUR_QUESTION=0 la retire.
const EVITER_FIN_SUR_QUESTION = process.env.EVITER_FIN_SUR_QUESTION !== "0";
const AGENT_SPEAKING_MAX_MS = Number(process.env.AGENT_SPEAKING_MAX_MS || 12000); // filet anti-surdite si le mark de fin de parole se perd ; un recapitulatif de commande depasse 12 s
const MAX_RELANCES_OUTILS = 4;
const BARGE_IN_DEFAUT = process.env.BARGE_IN === "1"; // repli quand l'agent ne vient pas de Dale Voz (voir le handler media)
// COUPER L'AGENT SUR UNE VRAIE PRISE DE PAROLE (16/09/2026). Deux signaux doivent s'accorder : Grok dit que
// le client parle (speech_started), et le pont mesure lui-meme au moins PAROLE_COUPURE_MS de voix au-dessus de
// SEUIL_SON_RMS sur les FENETRE_VOIX_MS dernieres millisecondes. Un « mmm » ou un « oui » n'y arrive pas, une
// phrase si. La voix se compte sur une fenetre glissante et non depuis l'evenement de Grok : son speech_started
// arrive jusqu'a 1,5 s apres le debut reel de la parole (appel de test enregistre), et un client qui parlait
// deux secondes par-dessus l'agent n'etait credite que de 320 ms, donc jamais entendu. Voir verifierCoupure.
// 400 ms (16/09/2026, appel de Coq) : a 700 ms, calibre sur le « Mmm » de synthese de l'appel de test (620 ms),
// ses vraies interruptions pendant que l'agent parlait mesuraient 680 et 620 ms de voix, et Chiara ne
// s'arretait jamais. Une interjection humaine (« attendez », « stop », « non non ») tient en 400 a 700 ms ;
// un souffle ou un clic reste en dessous.
const PAROLE_COUPURE_MS = Number(process.env.PAROLE_COUPURE_MS || 400);
// L'ACCUEIL SE COUPE APRES L'ANNONCE DE L'IA (16/09/2026, appel de Coq) : il ne se coupait jamais, et un client
// qui parlait dessus attendait ses 14 s. Ses ACCUEIL_PROTEGE_MS premieres secondes, celles qui disent que c'est
// une IA, restent protegees ; pendant ce temps un son doit faire PAROLE_ACCUEIL_MS pour devenir un tour.
const ACCUEIL_PROTEGE_MS = 5000;
const PAROLE_ACCUEIL_MS = 700;
const FENETRE_VOIX_MS = Number(process.env.FENETRE_VOIX_MS || 1500);
const SEUIL_SON_RMS = Number(process.env.SEUIL_SON_RMS || 600); // PCM16 ; le journal [son] de fin d'appel sert a le regler
// LE PONT DECIDE DE LA FIN DES TOURS (16/09/2026). Trois faits mesures sur l'API de Grok avant de le brancher :
// 1) son detecteur annonce la fin d'une phrase 1,4 a 1,6 s apres le dernier mot, quels que soient le seuil et
//    silence_duration_ms (voix de l'appel de test rejouee) : premier son a 2,2 s. En mode manuel
//    (audio.input.turn_detection: null ; `{ type: null }` a la racine NE le desactive PAS), le pont valide apres
//    FIN_DE_TOUR_MS de silence et le premier son arrive a 1,45 s ;
// 2) Grok ARRETE NET la reponse qu'il genere des qu'il entend le client, meme un « mmm », et la dit quand meme
//    « completed » : 1,2 s d'audio au lieu de 23,8 s sur le banc. C'etaient les fins de phrase coupees de Jacky.
//    Pendant qu'il genere, la voix du client est donc retenue par le pont et lui est envoyee juste apres ;
// 3) un son bref pendant que l'agent parle (« mmm », « oui ») n'est plus un tour : il est efface.
// TOURS=grok remet l'ancien fonctionnement (detecteur de Grok) sans toucher au code.
const TOURS_PAR_LE_PONT = (process.env.TOURS || "pont").toLowerCase() !== "grok";
// Repli seulement : l'attente de fin de phrase reglee dans l'onglet Voix de l'agent (silenceMs) prime. A 600 ms,
// « Euh des pizzas pour… deux personnes » faisait deux tours (appel de Coq, 16/09 19:17) : l'agent repondait
// pendant la pause, puis la suite de la phrase le coupait au premier mot.
const FIN_DE_TOUR_MS = Number(process.env.FIN_DE_TOUR_MS || 600);
const PREROLL_PAQUETS = 15;   // 300 ms de son envoyes avant le debut detecte d'une prise de parole
const TOUR_MAX_MS = 20000;    // filet : une ligne trop bruyante ne garde pas le tour ouvert indefiniment
const RELANCE_SUITE_MS = Number(process.env.RELANCE_SUITE_MS || 2500); // silence du client apres une reponse sans question
// REPONSE ANTICIPEE (17/09/2026, un testeur : « C'est un peu long à répondre », 1,8 s par tour). Un tour coutait
// l'attente de fin de phrase (900 ms pour Palazzo) PUIS ~0,7 s de Grok. Des ANTICIPATION_MS de silence, le pont
// valide deja la phrase et Grok genere ; le son n'est lache qu'a la fin du tour, donc la fin de phrase n'est pas
// plus courte. Si le client reprend avant (« Euh des pizzas pour… deux personnes »), la reponse est annulee
// (response.cancel) et effacee (conversation.item.delete), et la suite de la phrase part a Grok. Son message du
// client reste ouvert apres un commit tant que sa propre detection n'a pas clos la parole : la suite s'y ajoute,
// et le second commit valide le MEME message, entier. Effacer ce message puis renvoyer toute la phrase la
// doublait chez le modele (« Attendez, en fait, attendez, en fait, est-ce que… »). Bancs du 17/09 :
// test/bancs/banc-anticipation-protocole.mjs et banc-anticipation-ids.mjs (variante B).
// ⚠ 09/10/2026 : ce n'est plus vrai. xAI ouvre un NOUVEAU message pour la suite, dont la transcription reprend la
// phrase depuis le debut, et il REPOND DE LUI-MEME a chaque tampon envoye (voir ATTENTE_TEXTE_MS).
// ANTICIPATION_MS=0 remet l'ancien fonctionnement sans toucher au code.
// 17/09/2026 (choix de Coq) : descendu de 400 a 250 ms. Le son n'est toujours lache qu'a la fin du tour, donc
// la fin de phrase n'est pas plus courte ; on gagne 150 ms sur TOUS les tours, pics compris. Le prix est un peu
// plus d'anticipations annulees sur les pauses d'hesitation, et une annulation se solde en 30 a 210 ms.
// ⚠ CERVEAU=eleven : anticipation COUPEE par defaut (20/10/2026). Eleven Realtime ne sait pas effacer un element
// (conversation.item.delete : not_implemented) et, apres un response.cancel en vol, relance de lui-meme une reponse
// qui reste ouverte (« Conversation already has an active response »). ANTICIPATION_MS=250 reste possible pour mesurer.
// Depuis le 07/11/2026 le moteur se decide PAR APPEL (voir lib/moteur-appel.js) : la valeur se calcule pour le moteur de l'appel.
const anticipationMs = (eleven) => Number(process.env.ANTICIPATION_MS ?? (eleven ? 0 : 250));
const JOURNAL_GROK = process.env.JOURNAL_GROK === "1";
// ATTENDRE LE TEXTE DU CLIENT (09/10/2026). Grok repond a partir de la TRANSCRIPTION de la phrase, pas du son, et il
// REPOND DE LUI-MEME a chaque tampon envoye, meme avec turn_detection a null (banc : aucun response.create, deux
// reponses justes). Le response.create que le pont envoyait avec le commit arrivait AVANT la transcription finale et
// declenchait une reponse sur une phrase vide ou coupee : au premier tour d'un appel de Coq, Dany a REDIT tout
// l'accueil, puis au tour suivant a demande « de quel materiel s'agit-il ? » alors que l'appelant venait de dire
// « une etaline de chez KSB ». Banc : accueil redit 4 fois sur 4 avant, 0 apres. Le pont retient donc sa demande :
// elle n'est plus qu'un secours, ATTENTE_SECOURS_MS apres le texte final sans reponse de Grok, ou ATTENTE_TEXTE_MS
// apres la demande si le texte ne vient pas (0 : ancien fonctionnement, demande avec le commit).
const ATTENTE_TEXTE_MS = Number(process.env.ATTENTE_TEXTE_MS ?? 800);
const ATTENTE_SECOURS_MS = Number(process.env.ATTENTE_SECOURS_MS ?? 300);
// REPONSE SUR LE TEXTE, cerveau OpenAI (16/10/2026, vocal 9 de Damien). gpt-realtime repond a partir du SON, et la
// console comme le recap affichent la transcription d'un AUTRE modele (OPENAI_TRANSCRIPTION) : appel du 16/10,
// « Danica Guillot » ecrit, « C'est noté Dominique Guillou » dit dans la foulee. Deux oreilles, deux versions. Avec
// REPONSE_SUR_TEXTE=1, le pont attend la transcription finale de la phrase (comme pour Grok), REMPLACE le son du
// client par ce texte dans la conversation, puis demande la reponse : Dany repond a ce qui est ecrit, une seule
// oreille, celle qui avait deja les bons mots sur le son telephonique reel le 09/10. Si la transcription n'arrive
// pas en ATTENTE_TEXTE_OPENAI_MS, la reponse part sur le son, comme avant.
const REPONSE_SUR_TEXTE = process.env.REPONSE_SUR_TEXTE === "1";
const ATTENTE_TEXTE_OPENAI_MS = Number(process.env.ATTENTE_TEXTE_OPENAI_MS ?? 2500);
const VOIX_SANS_TEXTE_MS = Number(process.env.VOIX_SANS_TEXTE_MS ?? 400); // voix d'une vraie phrase a transcription vide
const PLANCHER_REPONSE_MS = Number(process.env.PLANCHER_REPONSE_MS ?? 80); // voir plancherVoix
const ANNULATION_VOIX_MS = 150; // voix du client apres le lancement qui annule l'anticipation (le seuil d'un son ignore)
// REPONSE JAMAIS CREEE (17/09/2026, meme testeur, 6,4 s de blanc). Un tour valide sans mot reconnaissable
// (« euh », « mmm ») ne cree aucun message chez Grok, qui ignore alors response.create EN SILENCE : ni
// response.created ni erreur (banc : un « mmm » de 0,8 s, rien en 20 s). Le filet attendait 8 s, pendant lesquelles
// la vraie question du client restait retenue. En mode manuel, response.created arrive 90 a 180 ms apres le commit
// (51 tours mesures) : au-dela de REPONSE_IGNOREE_MS, la demande est perdue.
// ⚠ CERVEAU=eleven : response.created n'arrive qu'APRES la transcription de la phrase (cascade), 0,3 a 1,5 s apres le commit
// (email epele de 6 s : au-dela de 1 s au banc du 20/10, le pont croyait la demande perdue et relachait la voix). 4 s.
const reponseIgnoreeMs = (eleven) => Number(process.env.REPONSE_IGNOREE_MS || (eleven ? 4000 : 1000)); // par appel, comme anticipationMs
// « MMM » D'ATTENTE (17/09/2026, choix de Coq). Une reponse sur cinq, Grok met 2,7 a 3,7 s a parler (cote xAI,
// hors de portee du pont) : le client entend un blanc. Quand rien n'est encore joue MMM_APRES_MS apres la fin de sa
// phrase et qu'une reponse est en route, l'agent fait « Mmm… » dans sa propre voix (Grok TTS, rendu en mu-law 8 kHz,
// produit une fois par voix et garde en memoire). Une fois par tour du client. MMM_APRES_MS=0 le coupe.
// Seuil a 2,4 s (repetition de demo du 17/09, choix de Coq) : a 1,8 s il partait sur 4 tours sur 6, dont 3 juste avant
// une reponse d'apres outil, qu'il retardait d'environ 0,5 s. Mesures avec l'anticipation : reponses rapides 1,1 a
// 1,6 s, reponses d'apres outil 1,9 a 2,35 s, pics de Grok au-dela de 2,7 s. Le seuil ne garde que les pics.
// ⛔ COUPE PAR DEFAUT (17/09/2026, Coq apres ecoute : « pas du tout naturel »). Le mecanisme reste en place pour un
// autre son ou une autre parade, mais aucun « Mmm » ne part tant que MMM_APRES_MS n'est pas pose sur le service.
const MMM_APRES_MS = Number(process.env.MMM_APRES_MS ?? 0);
// Appel de controle du 17/09 (15:34 UTC) : sur les tours avec outils plateforme, la relance est creee vers 1,7 s et son
// premier son arrive vers 2,4 s, pile sur le seuil : le « Mmm » partait 40 ms avant la reponse et la retardait de ~0,8 s.
// Un blocage de Grok, lui, se voit a une reponse CREEE depuis plus de 1,3 s sans aucun son (normal : 0,6 a 1,4 s).
// Donc pas de « Mmm » tant que la reponse en cours a ete creee il y a moins de MMM_CREEE_DEPUIS_MS : il attend, et ne
// part que si le son ne vient toujours pas.
const MMM_CREEE_DEPUIS_MS = Number(process.env.MMM_CREEE_DEPUIS_MS || 1300);
const MMM_TEXTE = process.env.MMM_TEXTE || "Mmm…";
// AMBIANCE DE SALLE (17/09/2026, apres le rejet du « Mmm » ; rendue CONTINUE le 19/09/2026).
// Ce qui gene dans un pic de Grok n'est pas l'absence de mot, c'est le SILENCE NUMERIQUE TOTAL : le G.711 de
// Twilio transmet le silence tel quel, donc un blanc de 3,7 s s'entend comme une ligne coupee. Un fond de
// salle tres bas enleve cette impression sans rien pretendre : personne ne l'entend comme une replique, donc
// rien ne peut sonner faux. Il ne compte PAS comme audible (finLecture ne bouge pas), donc la coupure de
// parole et la detection de tours continuent normalement et il ne retarde jamais la vraie reponse.
// ⚠ CORRECTION DU 19/09/2026 : le fond est desormais CONTINU, il ne se declenche plus sur les blancs.
// L'oreille detecte un DEBUT et une FIN de son bien mieux qu'un niveau constant, donc un fond qui s'allume
// quand il y a un blanc ne masque pas le blanc, il l'ANNONCE. C'est pour ca que la premiere version n'a
// jamais convaincu. Vapi, dont le fond marche bien, joue simplement une boucle du debut a la fin de l'appel
// (verifie sur leur API : `backgroundSound` n'accepte que off, office, ou une URL, sans aucune condition).
//
// Consequence technique : l'audio de l'agent est DEVERSE dans la file de Twilio sans cadencement temps reel,
// alors qu'un fond joue « a cote » partirait, lui, au rythme reel. Les deux se decaleraient. Le fond est donc
// MELANGE DANS les paquets de l'agent (voir envoyerMedia), et envoye seul uniquement quand rien d'autre ne part.
//
// AMBIANCE          nom d'un preset (voir lib/ambiance.js), chemin d'un WAV, URL d'un WAV, ou "off"
// AMBIANCE_GAIN     niveau en crete dans les blancs (0,06 = ~ -24 dB, sous le seuil de detection de voix)
// AMBIANCE_RATIO_VOIX  facteur applique pendant que l'agent parle (0,55) : au meme niveau, le fond encombre la voix
const AMBIANCE = process.env.AMBIANCE ?? "off";
const AMBIANCE_GAIN = Number(process.env.AMBIANCE_GAIN ?? 0.06);
const AMBIANCE_RATIO_VOIX = Number(process.env.AMBIANCE_RATIO_VOIX ?? 0.55);
console.log(`[ambiance] presets disponibles : ${listerAmbiances().map((a) => a.id).join(", ")}`);

// Resolution d'un choix d'ambiance, qu'il vienne de la variable d'environnement ou de la fiche de l'agent
// dans Dale Voz. Trois formes acceptees : un nom de preset, un chemin de fichier local, une URL de WAV.
// Le telechargement d'une URL est mis en cache pour l'execution : un client qui a depose son propre fond
// ne le fait pas retelecharger a chaque appel.
const cacheAmbianceUrl = new Map();
async function resoudreAmbiance(choix, gain, ratioVoix) {
  const nom = String(choix ?? "").trim();
  if (!nom || nom === "off" || nom === "aucune" || !(gain > 0)) return null;
  try {
    if (/^https?:\/\//i.test(nom)) {
      let wavBuffer = cacheAmbianceUrl.get(nom);
      if (!wavBuffer) { wavBuffer = await telechargerWav(nom); cacheAmbianceUrl.set(nom, wavBuffer); }
      return creerAmbiance({ wavBuffer, gain, ratioVoix });
    }
    if (nom.includes("/") || nom.includes("\\") || nom.endsWith(".wav")) {
      return creerAmbiance({ wavBuffer: fs.readFileSync(nom), gain, ratioVoix });
    }
    return creerAmbiance({ preset: nom, gain, ratioVoix });
  } catch (err) {
    // Une ambiance qui ne charge pas ne doit JAMAIS empecher un appel : on la coupe et on le dit.
    console.error(`[ambiance] « ${nom} » indisponible (${err.message}), appel sans fond sonore`);
    return null;
  }
}
// DOUBLURE (17/09/2026, apres le rejet du « Mmm »). Le blocage de Grok est propre a UNE SESSION : au banc, deux
// sessions recevant la meme question au meme instant n'ont jamais ete lentes ensemble (24 tours, la premiere des
// deux : 0 pic au-dela de 2 s, max 1007 ms, contre 2418 ms pour la plus lente seule). Plutot que de masquer le
// blanc, on demande la meme reponse a une seconde session quand la premiere est muette, et on joue celle qui
// parle. Voir lib/doublure.js pour la coherence des deux historiques. HEDGE_APRES_MS=0 la coupe entierement.
// Le seuil se compte depuis la CREATION de la reponse, pas depuis la fin de parole du client : une relance
// d'apres outil est creee tard mais parle vite, elle ne doit pas declencher la doublure. Une reponse normale
// parle entre 0,6 et 1,4 s apres sa creation. Valeur de travail : 1000 ms. Un seuil plus bas ne degrade RIEN
// (la primaire garde son avance et gagne la course), il coute seulement des generations jetees ; un seuil plus
// haut retarde d'autant la parade. Sur un blocage a 3,7 s, la doublure parle vers 1,9 s au lieu de 3,7 s.
const HEDGE_APRES_MS = Number(process.env.HEDGE_APRES_MS ?? 0);

// LECTURE (28/09/2026) : « grok » (defaut) garde la voix de Grok ; « elevenlabs » fait lire le texte de chaque
// reponse par ElevenLabs (voir lib/lecture-eleven.js). Reglages : ELEVENLABS_API_KEY, ELEVEN_VOIX (obligatoires),
// ELEVEN_MODELE (eleven_v4_turbo), ELEVEN_BALISE (balise de jeu posee devant chaque morceau, ex. l'accent),
// ELEVEN_STABILITE (0.5), ELEVEN_SIMILARITE (0.75), ELEVEN_LANGUE (« fr » : impose la langue de lecture).
// Retour arriere sans code : LECTURE=grok.
// Si ElevenLabs tombe pendant un appel (cle, quota, reseau), l'appel repasse sur la voix de Grok jusqu'a la fin.
const LECTURE_ELEVEN = configLectureEleven();
// RELECTURE_UNIQUE (15/10/2026) : la phrase dite a la place d'une deuxieme relecture de l'email (voir
// lib/relecture.js). Vide : garde coupee. Exige la lecture ElevenLabs.
const RELECTURE_UNIQUE = (process.env.RELECTURE_UNIQUE || "").trim();
if (RELECTURE_UNIQUE) console.log(`[relecture] une seule relecture de l'email${LECTURE_ELEVEN ? "" : " (INACTIVE : exige LECTURE=elevenlabs)"}, remplacement « ${RELECTURE_UNIQUE} »`);

// CERVEAU (01/10/2026) : « grok » (defaut) ou « openai ». Avec la voix lue par ElevenLabs, seul le TEXTE du
// modele sert. OpenAI Realtime en sortie texte seule rend son premier jeton en ~0,42 s (mediane, consigne de
// Palazzo) contre ~1 s pour Grok, et Grok a eu des pics de 3 a 5 s sur la moitie des tours le 30/09. Exige
// LECTURE=elevenlabs et OPENAI_API_KEY ; sinon Grok. Reglages : OPENAI_REALTIME_MODEL (gpt-realtime),
// OPENAI_TRANSCRIPTION (gpt-4o-mini-transcribe), OPENAI_VOIX (marin : voix de secours si ElevenLabs tombe).
// Retour arriere sans code : CERVEAU=grok.
// Le moteur DU SERVICE : celui d'un appel dont l'agent Dale Voz n'a choisi aucun cran (07/11/2026, lib/moteur-appel.js).
const CERVEAU_OPENAI_SERVICE = (process.env.CERVEAU || "grok").toLowerCase() === "openai" && Boolean(LECTURE_ELEVEN) && Boolean(process.env.OPENAI_API_KEY);
const OPENAI_REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || "gpt-realtime";
const OPENAI_TRANSCRIPTION = process.env.OPENAI_TRANSCRIPTION || "gpt-4o-mini-transcribe";
// Consigne de la transcription (05/10/2026). Sans elle, gpt-4o-mini-transcribe a saute tout un email epele au
// telephone et ecrit des lettres isolees en cyrillique ou en coreen (« Това », « 오 ») malgre language=fr. Mesure
// sur le segment epele de l'appel de controle de Dany (01/10, 3 passages) : gpt-4o-transcribe avec consigne 3/3
// exact, sans consigne 1/3, gpt-4o-mini-transcribe 0/3 avec ou sans. OPENAI_TRANSCRIPTION_PROMPT="" la retire.
// ⚠ Le modele par defaut reste mini : gpt-4o-transcribe est plus lent, et avec REDITE_ATTENTE_MS (600 ms par
// defaut) une transcription en retard fait jeter une vraie reponse. Dany le pose avec REDITE_ATTENTE_MS=0.
// La consigne n'est envoyee qu'aux modeles qui la prennent en texte libre : gpt-realtime-whisper et
// gpt-4o-transcribe-diarize la refusent (la session entiere serait rejetee), whisper-1 attend des mots-cles.
// La consigne PAR DEFAUT ne part qu'avec gpt-4o-transcribe, le seul modele ou elle a ete mesuree : sur mini elle
// n'apportait rien (0/3 avec ou sans) et n'a pas ete eprouvee face a la garde anti-redite de 600 ms (un « mmm »
// transcrit en lettres compterait comme une entree). OPENAI_TRANSCRIPTION_PROMPT la force sur tout modele qui l'accepte.
const TRANSCRIPTION_ACCEPTE_PROMPT = /^gpt-4o(-mini)?-transcribe(-\d{4}-\d{2}-\d{2})?$/.test(OPENAI_TRANSCRIPTION);
const OPENAI_TRANSCRIPTION_PROMPT = !TRANSCRIPTION_ACCEPTE_PROMPT ? "" : process.env.OPENAI_TRANSCRIPTION_PROMPT ?? (AGENT_LANG === "fr" && /^gpt-4o-transcribe/.test(OPENAI_TRANSCRIPTION)
  ? "Appel téléphonique en français. L'appelant épelle souvent son nom ou son adresse e-mail lettre par lettre (M, A, R, I, E), avec arobase, point, tiret, deux L, et des domaines comme gmail, hotmail, yahoo, orange, free."
  : "");
// La consigne pour le modele de transcription d'UN appel : celle du service quand l'appel garde son modele (rien ne
// change), sinon la meme regle appliquee au modele de l'appel (voix Eco : gpt-4o-transcribe) et a la langue de l'agent.
function consigneTranscription(modele, langue) {
  if (modele === OPENAI_TRANSCRIPTION && langue === AGENT_LANG) return OPENAI_TRANSCRIPTION_PROMPT; // AGENT_LANG du module : celle du service
  if (!/^gpt-4o(-mini)?-transcribe(-\d{4}-\d{2}-\d{2})?$/.test(modele)) return "";
  return process.env.OPENAI_TRANSCRIPTION_PROMPT ?? (langue === "fr" && /^gpt-4o-transcribe/.test(modele)
    ? "Appel téléphonique en français. L'appelant épelle souvent son nom ou son adresse e-mail lettre par lettre (M, A, R, I, E), avec arobase, point, tiret, deux L, et des domaines comme gmail, hotmail, yahoo, orange, free."
    : "");
}
const OPENAI_VOIX = process.env.OPENAI_VOIX || "marin";
// CERVEAU=eleven (20/10/2026, essai local) : Eleven Realtime (eleven_realtime_v1_max | _mini), API WebSocket compatible
// OpenAI Realtime (wss://api.elevenlabs.io/v1/convai/realtime), architecture en CASCADE (STT, LLM, TTS d'ElevenLabs).
// Le modele parle lui-meme : pas de LECTURE externe. Jeton ephemere (POST /v1/convai/realtime/client_secrets) puis
// session.update pour la consigne et les outils. Audio mu-law 8 kHz (audio/pcmu) de bout en bout, rien a convertir.
// Tours decides par le pont (turn_detection null : server_vad n'existe pas chez Eleven). Reglages : ELEVEN_REALTIME_MODEL,
// ELEVEN_REALTIME_VOIX (id de voix de la bibliotheque ou d'un clone), ELEVEN_REALTIME_DUREE_S (600 par defaut chez Eleven).
// Retour arriere sans code : CERVEAU=grok. N'est PAS le defaut.
const CERVEAU_ELEVEN_SERVICE = (process.env.CERVEAU || "grok").toLowerCase() === "eleven" && Boolean(process.env.ELEVENLABS_API_KEY);
const ELEVEN_REALTIME_MODEL = process.env.ELEVEN_REALTIME_MODEL || "eleven_realtime_v1_max";
const ELEVEN_REALTIME_VOIX = process.env.ELEVEN_REALTIME_VOIX || "brian";
const ELEVEN_REALTIME_DUREE_S = Number(process.env.ELEVEN_REALTIME_DUREE_S || 1800);
const ELEVEN_REALTIME_URL = process.env.ELEVEN_REALTIME_URL || "https://api.elevenlabs.io";
// BANC SEULEMENT : adresse de la session temps reel de xAI (jeton et WebSocket), pour jouer un faux Grok en local
// (test/parcours-test.mjs). Absente en production : la vraie API.
const XAI_REALTIME_BASE = (process.env.XAI_REALTIME_BASE || "https://api.x.ai").replace(/\/+$/, "");
if ((process.env.CERVEAU || "").toLowerCase() === "eleven" && !CERVEAU_ELEVEN_SERVICE) console.error("[cerveau] CERVEAU=eleven exige ELEVENLABS_API_KEY : Grok conserve");
// Les deux moteurs a protocole OpenAI (OpenAI Realtime, Eleven Realtime) partagent leurs reglages : audio mu-law en entree
// comme en sortie, message du client cree au commit, reponse demandee par le pont sans attendre de texte.
// (MOTEUR_COMPAT et sansBalises vivent desormais dans chaque appel : le moteur se decide par appel.)
// Session Eleven : `tools` DEJA a la forme OpenAI (type function). `complet` = avec la consigne et les outils (jeton de la
// doublure, qui n'a pas de session.update a faire), sinon le strict necessaire pour obtenir un jeton.
// `voix` et `langue` : celles de l'appel (voix choisie pour l'agent dans Dale Voz, langue de sa session).
function configSessionEleven({ instructions = "", tools = [], modele = ELEVEN_REALTIME_MODEL, jeton = false, voix = ELEVEN_REALTIME_VOIX, langue = AGENT_LANG } = {}) {
  return {
    type: "realtime",
    ...(jeton ? { model: modele, max_duration_seconds: ELEVEN_REALTIME_DUREE_S } : {}),
    ...(instructions ? { instructions } : {}),
    ...(tools.length ? { tools, tool_choice: "auto" } : {}),
    output_modalities: ["audio"],
    audio: {
      input: { format: { type: "audio/pcmu", rate: 8000 }, transcription: { language: langue }, turn_detection: null },
      output: { format: { type: "audio/pcmu" }, voice: voix },
    },
  };
}
// LE SOLDE ELEVENLABS POUR LES CHOIX PAR AGENT (07/11/2026). Le garde-fou de lib/garde-credits.js ne surveille qu'un
// service en CERVEAU=eleven et basculait par l'API Railway, resiliee : un agent en Naturelle ou Reactive n'etait plus
// protege du tout. Ici, le solde est relu au plus toutes les 10 min, en arriere-plan (un appel n'attend jamais), et
// moteurDeLAppel passe en Grok sous GARDE_CREDITS_SEUIL (5000 caracteres par defaut). Inconnu : aucun repli.
const soldeEleven = { valeur: null, le: 0, enCours: false };
function soldeElevenAvecCache() {
  const cle = process.env.ELEVENLABS_API_KEY;
  if (cle && !soldeEleven.enCours && Date.now() - soldeEleven.le > 10 * 60 * 1000) {
    soldeEleven.enCours = true;
    lireSolde({ cle })
      .then((s) => { soldeEleven.valeur = s.reste; })
      .catch((e) => console.error(`[garde] solde ElevenLabs illisible : ${e.message}`))
      .finally(() => { soldeEleven.le = Date.now(); soldeEleven.enCours = false; });
  }
  return soldeEleven.valeur;
}
soldeElevenAvecCache(); // premiere lecture au demarrage : le premier appel a deja un solde
if ((process.env.CERVEAU || "").toLowerCase() === "openai" && !CERVEAU_OPENAI_SERVICE) console.error("[cerveau] CERVEAU=openai exige LECTURE=elevenlabs et OPENAI_API_KEY : Grok conserve");
console.log(`[cerveau] service : ${CERVEAU_ELEVEN_SERVICE ? `Eleven Realtime ${ELEVEN_REALTIME_MODEL}, voix ${ELEVEN_REALTIME_VOIX}, audio mu-law de bout en bout` : CERVEAU_OPENAI_SERVICE ? `OpenAI ${OPENAI_REALTIME_MODEL}, sortie texte, transcription ${OPENAI_TRANSCRIPTION}${OPENAI_TRANSCRIPTION_PROMPT ? " avec consigne" : ""}` : "Grok"}`);
console.log(`[lecture] ${LECTURE_ELEVEN ? `ElevenLabs voix=${LECTURE_ELEVEN.voix} modele=${LECTURE_ELEVEN.modele} balise=${LECTURE_ELEVEN.balise ? `« ${LECTURE_ELEVEN.balise} »` : "aucune"}` : "voix de Grok"}`);
// Accueil fixe (ACCUEIL_TEXTE, pont sans Dale Voz comme Dany) : synthetise des le demarrage, pour que le premier
// appel apres un redeploiement ne paie pas ~2 s de synthese au decroche (mesure au banc de Dany, 01/10/2026).
if (LECTURE_ELEVEN && (process.env.ACCUEIL_TEXTE || "").trim()) {
  const debut = Date.now();
  creerLectureEleven(LECTURE_ELEVEN).accueil(saluerSelonHeure(process.env.ACCUEIL_TEXTE.trim()))
    .then(({ ulaw }) => console.log(`[accueil] pre-enregistre au demarrage en ${Date.now() - debut} ms, ${(ulaw.length / 8000).toFixed(1)} s`))
    .catch((err) => console.log(`[accueil] synthese au demarrage en echec (${err.message}), elle sera retentee au premier appel`));
}
// Jeu demande au modele quand il doit dire l'accueil lui-meme (secours si ElevenLabs tombe, ou pas de lecture).
const ACCUEIL_JEU = process.env.ACCUEIL_JEU || "avec le sourire et beaucoup d'entrain, comme une Italienne ravie d'accueillir";
// FIN DE TOUR PAR MODELE (18/09/2026). Le pont conclut aujourd'hui qu'un client a fini quand il a compte
// FIN_DE_TOUR_MS de silence. C'est le plus gros poste de latence qui reste, et c'est ce qui coupe la parole a
// qui hesite : mesure sur 400 tours humains reels (corpus livekit/eot-bench-data, part francaise), le
// detecteur d'energie coupe 17,6 % des hesitations pour 685 ms d'attente moyenne. Smart Turn v3 regarde la
// forme d'onde, donc la prosodie : a attente egale, 10 % de coupures, soit 40 % d'interruptions en moins.
// Le modele REMPLACE le seuil de silence, il ne s'y empile pas : finDeTourMs ne sert plus que de FILET, pour
// les 30 a 43 % de fins de tour qu'il ne reconnait pas. EOT_MODELE=0 rend le pont d'avant, sans toucher au
// code. Reglage mesure au banc (10 % de coupures, 697 ms d'attente moyenne) : 0,98 / 500 ms / filet 900 ms.
// Le modele tourne dans un fil separe (voir lib/fin-de-tour.mjs) : son mel en JS pur bloquerait la pompe audio.
const EOT_MODELE = process.env.EOT_MODELE === "1";
const EOT_SEUIL = Number(process.env.EOT_SEUIL ?? 0.98);
const EOT_DELAI_MS = Number(process.env.EOT_DELAI_MS ?? 500);
const EOT_CADENCE_MS = Number(process.env.EOT_CADENCE_MS ?? 100);
// Battement laisse a la transcription du client avant de conclure qu'un tour ne portait aucun mot (voir
// `entreeNouvelle`). REDITE_ATTENTE_MS=0 desactive la garde anti-redite sans toucher au code.
const REDITE_ATTENTE_MS = Number(process.env.REDITE_ATTENTE_MS ?? 600);
// BANC SEULEMENT : retarde artificiellement le son de la primaire pour que la doublure gagne a coup sur. Sans
// lui, reproduire un blocage de Grok demande d'attendre un vrai pic (une reponse sur cinq). Ne jamais poser en
// production : la primaire est alors muette pendant ce delai meme quand elle repond vite.
const DOUBLURE_TEST_MS = Number(process.env.DOUBLURE_TEST_MS || 0);
// FINS DE PHRASE AVALEES (diagnostic du 17/09/2026, bancs test/bancs/banc-fin-coupee*.mjs). Grok lache le dernier
// signe d'une reponse, et avec lui la fin de la derniere syllabe, quand ce signe est un « ? » PRECEDE D'UNE ESPACE,
// comme le veut la typographie francaise : « Très bien. C'est pour quel prénom ? » s'entend « …pour quel prix ? »
// 3 fois sur 3, « …prénom? » 0 fois sur 3 ; « Vous la prenez ? » 2 sur 3, « prenez? » 0 sur 3. Ni le format audio
// (8, 16, 24 kHz, mu-law), ni la vitesse (1,0 a 1,2), ni la ligne n'y sont pour rien : aucun son n'arrive apres
// response.done, la transcription de Grok perd elle aussi son « ? ». Le modele imite la typographie de sa consigne :
// on retire ces espaces de TOUT ce qui lui est envoye, et on lui demande de coller le « ? » (banc en conversation :
// plus aucune espace ecrite, aucune fin avalee). TYPO_COLLEE=0 remet le texte tel quel.
const TYPO_COLLEE = process.env.TYPO_COLLEE !== "0";
const collerPonctuation = (s) => (TYPO_COLLEE && typeof s === "string" ? s.replace(/[   ]+([?!;:])/g, "$1") : s);
const CONSIGNE_PONCTUATION = "Écriture de tes réponses : le point d'interrogation et le point d'exclamation se collent au mot qui précède, sans espace avant (« C'est pour quel prénom? », « Parfait! »). Jamais « prénom ? » : au téléphone, cette espace fait avaler la fin de ta phrase.";
const sonsDAttente = new Map(); // "voix|vitesse|texte" -> Promise<Buffer mu-law | null>
function sonDAttente(voix, vitesse) {
  const cle = `${voix}|${vitesse}|${MMM_TEXTE}`;
  if (!sonsDAttente.has(cle)) {
    sonsDAttente.set(cle, (async () => {
      try {
        const r = await fetch("https://api.x.ai/v1/tts", {
          method: "POST",
          headers: { authorization: `Bearer ${XAI_API_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ text: MMM_TEXTE, voice_id: voix, language: AGENT_LANG, output_format: { codec: "mulaw", sample_rate: 8000 }, speed: vitesse }),
        });
        if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160)}`);
        const son = rognerSon(Buffer.from(await r.arrayBuffer()));
        if (!son.length) throw new Error("son vide");
        console.log(`[attente] « ${MMM_TEXTE} » pret pour la voix ${voix} (${(son.length / 8000).toFixed(2)} s)`);
        return son;
      } catch (err) {
        console.error(`[attente] « ${MMM_TEXTE} » impossible pour la voix ${voix} : ${err.message}`);
        sonsDAttente.delete(cle); // l'appel suivant reessaie
        return null;
      }
    })());
  }
  return sonsDAttente.get(cle);
}
// Le son rendu par la synthese commence et finit par du silence : chaque milliseconde gardee retarde la vraie
// reponse qui le suit en file. On garde 20 ms avant la voix et 60 ms apres, en fondu pour eviter un clic.
function rognerSon(ulaw) {
  const n = Math.floor(ulaw.length / 160);
  let premier = -1, dernier = -1;
  for (let k = 0; k < n; k++) {
    let s = 0;
    for (let i = 0; i < 160; i++) { const v = ulawDecodeSample(ulaw[k * 160 + i]); s += v * v; }
    if (Math.sqrt(s / 160) >= SEUIL_SON_RMS) { if (premier < 0) premier = k; dernier = k; }
  }
  if (premier < 0) return Buffer.alloc(0);
  const debut = Math.max(0, premier - 1) * 160, fin = Math.min(n, dernier + 4) * 160;
  const son = Buffer.from(ulaw.subarray(debut, fin));
  const fondu = Math.min(320, son.length >> 2);
  for (let i = 0; i < fondu; i++) {
    son[i] = ulawEncodeSample(Math.round(ulawDecodeSample(son[i]) * (i / fondu)));
    const j = son.length - 1 - i;
    son[j] = ulawEncodeSample(Math.round(ulawDecodeSample(son[j]) * (i / fondu)));
  }
  return son;
}
function rmsPcm16(buf) {
  const n = buf.length >> 1;
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2); s += v * v; }
  return Math.sqrt(s / n);
}
// Phrase de recapitulatif qui appelle un oui du client (sinon : une reponse qui cite des euros et pose une question).
const RECAP_RE = /c'est bien ça|c'est correct|est-ce (bien )?(correct|ça)|je récapitule|récapitul|ça vous va|is that (right|correct)|does that sound|es correcto|está bien así|è corretto|va bene così/i; // relances apres outil par tour client : au-dela, l'agent s'enchaine tout seul

if (!XAI_API_KEY) console.error("[boot] ATTENTION: XAI_API_KEY manquante");

// Transfert vers un humain : offert seulement si le numero est lisible. Un numero mal saisi
// se dit au demarrage, plutot que de promettre au client un transfert qui echouerait.
const TRANSFERT_NUMERO = numeroE164(process.env.TRANSFERT_NUMERO);
const TRANSFERT_NOM = (process.env.TRANSFERT_NOM || "").trim();
if (process.env.TRANSFERT_NUMERO && !TRANSFERT_NUMERO) console.error("[boot] TRANSFERT_NUMERO illisible, transfert desactive");
else if (TRANSFERT_NUMERO) console.log(`[boot] transfert d'appel vers ${TRANSFERT_NOM || "l'equipe"} actif`);
// Les transferts en cours, par CallSid de l'appel d'origine (voir lib/transfert.js).
const registreTransferts = creerRegistreTransferts();

// LE COMPTE RENDU D'UN TRANSFERT : la trace dans le fil Dale Voz (une fois), les secondes passees avec l'humain, et
// l'alerte a l'equipe quand l'appel est a rappeler (une fois). Appele par /apres-transfert, par la surveillance (Twilio
// n'a jamais rappele l'action : l'appelant a raccroche pendant la sonnerie), et quand la reprise n'arrive pas.
// Sans Dale Voz, l'alerte passe par le profil local du restaurant, comme un message transmis.
async function ecrireCompteRendu(sid, e, { issue, secondes = 0, alerte = "" }) {
  // La premiere partie de l'appel, ecrite par finalize() ; 15 s au plus, une ecriture perdue ne bloque rien.
  try { await Promise.race([e.ecrit, new Promise((r) => setTimeout(r, 15000))]); } catch {}
  const trace = !e.traceEcrite && issue;
  const aRappeler = alerte && !e.alerteEnvoyee ? alerte : "";
  if (!trace && !aRappeler) return;
  if (trace) e.traceEcrite = true;
  if (aRappeler) e.alerteEnvoyee = true;
  if (e.dv) {
    await enregistrerAppel({
      tenantId: e.dv.tenantId,
      agentSlug: e.dv.agentSlug,
      turns: [],
      // Sans fil connu (premiere ecriture perdue), Dale Voz le retrouve par le CallSid.
      ...(e.sessionId ? { sessionId: e.sessionId } : { appelId: sid }),
      userId: frPhone(e.from) || undefined,
      locale: e.dv.locale,
      diagnostic: trace ? `transfert ${issue}${secondes ? ` (${secondes} s)` : ""}` : "alerte de rappel apres transfert",
      ...(trace ? { transfert: { nom: e.reglage?.nom, numero: e.reglage?.numero, statut: issue, secondes, motif: e.motif } } : {}),
      ...(aRappeler ? { aRappeler } : {}),
    });
  } else if (aRappeler && pizzeria) {
    pizzeria.runAsync("transmettre_message", { motif: aRappeler }, { callSid: sid || null, from: frPhone(e.from) });
  }
}

// LA SURVEILLANCE D'UN TRANSFERT : si Twilio ne rappelle jamais l'action du <Dial> (l'appelant a raccroche pendant la
// sonnerie), personne ne serait prevenu. On regarde l'appel d'origine chez Twilio apres la sonnerie, puis toutes les
// cinq minutes tant qu'il est en cours (une conversation avec l'humain peut durer).
async function surveillerTransfert(sid) {
  const e = registreTransferts.lire(sid);
  if (!e || e.actionRecue) return;
  const etat = await etatAppelTwilio({ accountSid: e.accountSid, authToken: e.authToken, callSid: sid });
  if (!etat || ["queued", "ringing", "in-progress"].includes(etat)) {
    e.surveillance = setTimeout(() => surveillerTransfert(sid), 5 * 60 * 1000);
    return;
  }
  console.log(`[transfert] appel fini (${etat}) sans retour du transfert : l'appelant a raccroche pendant la sonnerie sid=${sid}`);
  await ecrireCompteRendu(sid, e, {
    issue: "sans_reponse",
    alerte: texteARappeler({ issue: "sans_reponse", nom: e.reglage?.nom, motif: e.motif, langue: e.langue, raccroche: true }),
  });
  registreTransferts.retirer(sid);
}
// Identifiants du compte quand le numero n'est pas rattache a Dale Voz (Dale Voz les donne par numero sinon).
const TWILIO_LOCAL = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN
  ? { accountSid: process.env.TWILIO_ACCOUNT_SID, authToken: process.env.TWILIO_AUTH_TOKEN }
  : null;

const pizzeria = process.env.AGENT_TOOLS === "pizzeria"
  ? createPizzeria({
      menuFile: process.env.MENU_FILE || "menus/palazzo.json",
      dataFile: process.env.DATA_FILE || "",
      capaciteParQuart: Number(process.env.CAPACITE_PAR_QUART || 15),
      reserveParQuart: Number(process.env.RESERVE_PAR_QUART || 0),
      delaiMinMinutes: Number(process.env.DELAI_MIN_MINUTES || 20),
      maxPizzas: Number(process.env.MAX_PIZZAS || 20),
      services: process.env.SERVICES || "11:30-14:30,18:30-22:30",
      timeZone: process.env.TIME_ZONE || "Europe/Paris",
      // Le tableau du restaurant dans Dale Voz (17/09/2026) : commandes et rappels y sont ecrits,
      // pause, delai, ruptures et quarts fermes y sont relus. Sans Dale Voz, tout reste local.
      distant: dalevozActif
        ? { lireEtat: lireRestaurant, ecrireCommande: ecrireCommandeRestaurant, ecrireRappel: ecrireRappelRestaurant, pousserCarte: pousserCarteRestaurant }
        : null,
    })
  : null;

// Historique des derniers appels (pour le tableau de bord /admin).
// Persiste sur un volume Railway si CALLS_FILE est defini (sinon en memoire, perdu au redeploiement).
const CALLS_FILE = process.env.CALLS_FILE || "";
function loadCalls() {
  if (!CALLS_FILE) return [];
  try { const a = JSON.parse(fs.readFileSync(CALLS_FILE, "utf8")); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveCalls() {
  if (!CALLS_FILE) return;
  try { fs.writeFileSync(CALLS_FILE, JSON.stringify(recentCalls)); } catch (e) { console.error("[calls] save KO", e.message); }
}
const recentCalls = loadCalls(); // { ts, from, sid, endReason, dialog }
function pushCall(c) { recentCalls.unshift(c); if (recentCalls.length > 100) recentCalls.length = 100; saveCalls(); }
function escHtml(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function normLine(s) { return String(s).toLowerCase().replace(/[^0-9a-zà-ÿ@ ]/gi, " ").replace(/\s+/g, " ").trim(); }
function frPhone(e164) { const m = String(e164 || "").replace(/\s/g, "").match(/^\+33(\d{9})$/); return m ? "0" + m[1] : (e164 || ""); }

// Ce que l'agent doit savoir quand il reprend un appel que personne n'a pris (voir lib/transfert.js).
const LIBELLES_ISSUE = {
  sans_reponse: "personne n'a décroché",
  occupe: "la ligne était occupée",
  refuse: "la personne appelée n'a pas pris l'appel",
  echec: "le transfert n'a pas pu se faire",
};
function consigneReprise(e) {
  const qui = e.reglage?.nom || "le conseiller";
  return [
    "# Reprise après un transfert",
    `Tu as essayé de transférer cet appel à ${qui}, mais ${LIBELLES_ISSUE[e.issue] || "personne n'a pris l'appel"}. Le client est toujours en ligne, et ta première phrase vient de le lui dire.`,
    "Ne propose plus de transfert pendant cet appel. Prends son message : ce qu'il veut, son nom, et quand le rappeler (son numéro est déjà connu). Dis-lui ensuite qu'on le rappelle, puis termine poliment.",
    e.dialogue ? `Ce qui s'est dit avant le transfert :\n${e.dialogue}` : "",
  ].filter(Boolean).join("\n");
}
// Numero FR -> lecture orale pre-calculee par paires (deterministe cote JS). On NE laisse PAS Grok
// calculer les groupes/mots : il se trompe sur les longues suites de chiffres et les nombres composes
// (quatre-vingt-seize, soixante-dix-huit...). On lui donne la phrase finie a repeter telle quelle.
function frUnit(n) { return ["zéro","un","deux","trois","quatre","cinq","six","sept","huit","neuf","dix","onze","douze","treize","quatorze","quinze","seize","dix-sept","dix-huit","dix-neuf"][n]; }
function frTwoDigits(n) {
  if (n < 20) return frUnit(n);
  if (n < 70) { const t = Math.floor(n / 10), u = n % 10, tw = { 2: "vingt", 3: "trente", 4: "quarante", 5: "cinquante", 6: "soixante" }[t]; return u === 0 ? tw : u === 1 ? tw + "-et-un" : tw + "-" + frUnit(u); }
  if (n < 80) return n === 71 ? "soixante-et-onze" : "soixante-" + frUnit(n - 60);
  if (n === 80) return "quatre-vingts";
  return "quatre-vingt-" + frUnit(n - 80); // 81..99 (dont 90..99 = quatre-vingt-dix..dix-neuf)
}
function frPhoneSpoken(fr) {
  const d = String(fr).replace(/\D/g, ""), out = [];
  for (let i = 0; i < d.length; i += 2) {
    const p = d.slice(i, i + 2);
    if (p.length === 1) out.push(frUnit(Number(p)));
    else if (p[0] === "0") out.push("zéro " + frUnit(Number(p[1])));
    else out.push(frTwoDigits(Number(p)));
  }
  return out.join(", ");
}

// Instruction de l'agent de reception (cf. agent-voiceflow-creator : voice_intake.md / voice_agent.md).
// Configurable par env (AGENT_NAME / BUSINESS_NAME / BUSINESS_DESC), surchargeable via RECEPTION_PROMPT.
const PROMPT_FROM_FILE = process.env.PROMPT_FILE
  ? fs.readFileSync(process.env.PROMPT_FILE, "utf8").replace("{{CARTE}}", pizzeria ? pizzeria.carteTexte() : "")
  : "";
const RECEPTION_PROMPT = process.env.RECEPTION_PROMPT || PROMPT_FROM_FILE || `Tu es ${AGENT_NAME}, l'assistant vocal telephonique de ${BUSINESS_NAME}${BUSINESS_DESC ? " (" + BUSINESS_DESC + ")" : ""}. Tu decroches quand le standard est ferme (hors horaires). Tu vouvoies, tu es chaleureux, calme et clair, une idee par phrase, une seule question a la fois.

Tu fais le tri :
- Question simple que tu connais (horaires, adresse, services) : tu reponds directement, tu ne demandes aucune coordonnee.
- Vrai besoin (devis, SAV, suivi, demande de rappel) : tu qualifies puis tu transmets pour rappel. Tu captes, dans l'ordre, une info a la fois : le besoin precis, puis le nom et le prenom, puis l'adresse email (demandee une seule fois, sans epeler), puis la ville. Le numero de telephone est deja connu (le numero appelant).

Tu confirmes a voix haute les marques, references et noms (pieges phonetiques). Tu ne donnes jamais de prix, de delai ferme ni de disponibilite ; tu dis qu'un conseiller confirmera. Tu n'inventes jamais une information.

A la fin, tu dis une phrase de cloture ("toute l'equipe vous remercie, un conseiller vous rappellera, bonne journee") et tu laisses la personne raccrocher. Tu n'envoies aucun mail toi-meme : le recap part automatiquement.

Reponds toujours en ${AGENT_LANG === "es" ? "espagnol" : AGENT_LANG === "en" ? "anglais" : "francais"}.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// File de reessai en memoire : si n8n est injoignable au raccrochage, on garde
// le recap et on retente, pour qu'un hoquet reseau ne perde jamais un appel.
const pendingRecaps = [];

async function postRecap(payload, attempts) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(N8N_RECAP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (r.ok) return true;
      console.error(`[recap] n8n status ${r.status} (essai ${i + 1}/${attempts}) sid=${payload.call_sid}`);
    } catch (e) {
      console.error(`[recap] echec POST essai ${i + 1}/${attempts} sid=${payload.call_sid}: ${e.message}`);
    }
    if (i < attempts - 1) await sleep(1000 * Math.pow(2, i)); // 1s, 2s, 4s...
  }
  return false;
}

// Reessai de fond toutes les 60s pour les recaps qui n'ont pas pu partir au raccrochage.
setInterval(async () => {
  if (!pendingRecaps.length || !N8N_RECAP_URL) return;
  const batch = pendingRecaps.splice(0, pendingRecaps.length);
  for (const p of batch) {
    const ok = await postRecap(p, 2);
    if (ok) console.log(`[recap] renvoye depuis la file sid=${p.call_sid}`);
    else pendingRecaps.push(p);
  }
}, 60000);

function renderCommandes() {
  if (!pizzeria) return "";
  const euros = (x) => (x == null ? "?" : x.toFixed(2).replace(".", ",") + " €");
  const cmds = pizzeria.commandes().map((c) => `<div style="border:1px solid #e5e7eb;border-radius:10px;padding:12px 16px;margin:10px 0;background:#fff">
      <div style="font-weight:600">N° ${escHtml(c.numero)} &middot; ${escHtml(c.prenom)} &middot; retrait ${escHtml(c.jour)} à ${escHtml(c.heure_retrait)} &middot; ${euros(c.total_eur)}</div>
      <div style="font-size:12px;color:#4b5563;margin:2px 0 6px">prise le ${escHtml(c.ts)} &middot; ${escHtml(c.telephone || "numéro inconnu")}</div>
      ${c.lignes.map((l) => `<div style="font-size:14px">${l.quantite} × ${escHtml(l.produit)}${l.supplements.length ? " + " + escHtml(l.supplements.join(", ")) : ""}${l.retraits.length ? " sans " + escHtml(l.retraits.join(", ")) : ""}${l.remarque ? " (" + escHtml(l.remarque) + ")" : ""} &middot; ${euros(l.sous_total_eur)}</div>`).join("")}
      ${c.remarque ? `<div style="font-size:13px;margin-top:4px">Remarque : ${escHtml(c.remarque)}</div>` : ""}
    </div>`).join("") || '<p style="color:#4b5563">Aucune commande.</p>';
  const msgs = pizzeria.messages().map((m) => `<div style="border:1px solid #fde68a;border-radius:10px;padding:10px 16px;margin:8px 0;background:#fffbeb">
      <div style="font-weight:600">${escHtml(m.motif)} &middot; ${escHtml(m.prenom || "sans prénom")} &middot; ${escHtml(m.telephone || "numéro inconnu")}</div>
      <div style="font-size:12px;color:#4b5563">${escHtml(m.ts)}</div>
      ${m.details ? `<div style="font-size:14px;margin-top:4px">${escHtml(m.details)}</div>` : ""}
    </div>`).join("") || '<p style="color:#4b5563">Aucun message.</p>';
  return `<h2 style="font-size:16px;margin:0 0 4px">Commandes</h2>${cmds}
    <h2 style="font-size:16px;margin:18px 0 4px">Messages à rappeler</h2>${msgs}<div style="height:18px"></div>`;
}

function renderDashboard() {
  const cfg = `voix ${GROK_VOICE} · vitesse ${GROK_SPEED} · VAD ${GROK_VAD_THRESHOLD} · raisonnement ${GROK_REASONING} · rate ${GROK_RATE} · langue ${AGENT_LANG}`;
  const calls = recentCalls.map((c) => {
    const lines = escHtml(c.dialog).split("\n").map((l) => {
      const m = l.match(/^(Client|Agent)\s*:\s*([\s\S]*)$/);
      if (!m) return `<div>${l}</div>`;
      const who = m[1] === "Client" ? "Client" : AGENT_NAME;
      const color = m[1] === "Client" ? "#1d4ed8" : "#0a7d4b";
      return `<div style="margin:2px 0"><span style="color:${color};font-weight:600">${who}</span> : ${m[2]}</div>`;
    }).join("");
    return `<div style="border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;margin:12px 0;background:#fff">
      <div style="font-size:12px;color:#6b7280;margin-bottom:8px">${escHtml(c.ts)} &middot; ${escHtml(c.from || "inconnu")} &middot; fin : ${escHtml(c.endReason)}</div>
      <div style="font-size:14px;line-height:1.5;color:#111827">${lines}</div>
    </div>`;
  }).join("") || '<p style="color:#6b7280">Aucun appel enregistre pour le moment.</p>';
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(AGENT_NAME)} - ${escHtml(BUSINESS_NAME)} - suivi</title></head>
  <body style="font-family:Segoe UI,Roboto,Arial,sans-serif;background:#f3f4f6;margin:0;padding:24px;color:#111827">
  <div style="max-width:780px;margin:0 auto">
    <h1 style="font-size:22px;margin:0 0 4px">${escHtml(AGENT_NAME)} &middot; ${escHtml(BUSINESS_NAME)}</h1>
    <div style="color:#6b7280;font-size:13px;margin-bottom:18px">${escHtml(cfg)} &middot; ${recentCalls.length} appel(s) en memoire</div>
    <details style="background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;margin-bottom:18px">
      <summary style="cursor:pointer;font-weight:600">Prompt actuel de l'agent</summary>
      <pre style="white-space:pre-wrap;font-size:12px;color:#374151;margin-top:10px">${escHtml(RECEPTION_PROMPT)}</pre>
    </details>
    ${renderCommandes()}
    <h2 style="font-size:16px;margin:0 0 4px">Derniers appels (le plus recent en haut)</h2>
    ${calls}
  </div></body></html>`;
}

const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/admin") {
    const key = new URL(req.url, "http://x").searchParams.get("key") || "";
    if (!ADMIN_KEY || key !== ADMIN_KEY) { res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" }); res.end("non autorise"); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderDashboard());
    return;
  }
  if (path === "/twiml") {
    // Webhook Voice de Twilio : renvoie le TwiML qui connecte l'appel au pont WS.
    // On injecte le numero appelant (From), le numero appele (To) et le CallSid :
    // le pont resout ensuite l'agent Dale Voz a partir du numero appele.
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const post = Object.fromEntries(new URLSearchParams(body));
      const query = new URL(req.url, "http://x").searchParams;
      const propre = (v) => String(v || "").replace(/[<>&"']/g, "");
      const from = propre(post.From || query.get("From"));
      const to = propre(post.To || query.get("To"));
      const callSid = propre(post.CallSid || query.get("CallSid"));
      const host = req.headers.host;

      // Numero rattache a un agent Dale Voz : on verifie que l'appel vient bien
      // de Twilio avant de decrocher. L'adresse du webhook est publique, sans
      // cette verification n'importe qui ferait parler l'agent d'un client.
      let tenantId = "";
      if (dalevozActif && to) {
        const r = await resoudreNumero(to);
        if (r.inconnu) {
          console.error(`[twiml] numero inconnu ${to}`);
          res.writeHead(404, { "Content-Type": "text/xml" });
          res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Say language="fr-FR">Ce numéro n'est pas configuré.</Say><Hangup/></Response>`);
          return;
        }
        // Espace sans credits : une phrase, puis on raccroche, sans ouvrir de session vocale.
        if (r.refus) {
          const langue = { fr: "fr-FR", es: "es-ES", en: "en-US" }[r.refus.locale] || "fr-FR";
          const phrase = r.refus.message || "Ce service n'est pas disponible pour le moment. Merci de rappeler plus tard.";
          console.error(`[twiml] credits epuises, appel refuse sid=${callSid} to=${to}`);
          res.writeHead(200, { "Content-Type": "text/xml" });
          res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Say language="${langue}">${escHtml(phrase)}</Say><Hangup/></Response>`);
          return;
        }
        // Plateforme injoignable : on decroche quand meme, sur la config locale.
        // Une panne de la console ne doit pas faire taire les numeros branches.
        if (r.canal) {
          const urlComplete = `https://${host}${req.url}`;
          const signature = req.headers["x-twilio-signature"] || "";
          if (!signatureTwilioValide({ authToken: r.canal.authToken, url: urlComplete, params: post, signature })) {
            console.error(`[twiml] signature Twilio refusee sid=${callSid} to=${to}`);
            res.writeHead(403, { "Content-Type": "text/plain" });
            res.end("signature invalide");
            return;
          }
          tenantId = r.canal.tenantId;
        } else {
          console.error(`[twiml] plateforme injoignable, repli sur la config locale to=${to}`);
        }
      }

      const params = [
        `<Parameter name="from" value="${from}"/>`,
        to ? `<Parameter name="to" value="${to}"/>` : "",
        callSid ? `<Parameter name="callSid" value="${callSid}"/>` : "",
      ].join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://${host}/twilio">${params}</Stream></Connect></Response>`;
      if (tenantId) console.log(`[twiml] appel accepte to=${to} sid=${callSid}`);
      res.writeHead(200, { "Content-Type": "text/xml" });
      res.end(xml);
    });
    return;
  }
  if (path === "/apres-transfert" || path === "/transfert/annonce" || path === "/transfert/reponse") {
    // Les trois adresses que Twilio rappelle pendant un transfert (voir lib/transfert.js) :
    //   /transfert/annonce  message chuchote a la personne appelee (url de <Number>) ;
    //   /transfert/reponse  sa touche (action du <Gather>) : 1 la met en relation ;
    //   /apres-transfert    fin de la sonnerie ou de la conversation (action du <Dial>).
    // `?appel=` porte le CallSid de l'appel d'origine : la jambe de la personne appelee a le
    // sien, et c'est l'origine qui designe l'entree du registre. Meme verification de signature
    // que /twiml, avec les identifiants du numero : sans elle, n'importe qui pourrait se faire
    // passer pour une personne qui a pris l'appel, ou deposer de faux appels « a rappeler ».
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const post = Object.fromEntries(new URLSearchParams(body));
      const query = new URL(req.url, "http://x").searchParams;
      const sid = query.get("appel") || post.CallSid || "";
      const entree = registreTransferts.lire(sid);
      let authToken = entree?.authToken || null;
      if (!authToken && dalevozActif && post.To) authToken = (await resoudreNumero(post.To, { reprise: true })).canal?.authToken || null;
      if (!authToken && TWILIO_LOCAL) authToken = TWILIO_LOCAL.authToken;
      const signatureOk = authToken
        ? signatureTwilioValide({ authToken, url: `https://${req.headers.host}${req.url}`, params: post, signature: req.headers["x-twilio-signature"] || "" })
        : false; // ni Dale Voz ni identifiants : aucun transfert n'a pu partir d'ici, rien a accepter
      if (!signatureOk) {
        console.error(`[transfert] ${path} refuse (signature) sid=${sid}`);
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("signature invalide");
        return;
      }
      const repondre = (twiml) => { res.writeHead(200, { "Content-Type": "text/xml" }); res.end(twiml); };

      if (path === "/transfert/annonce") {
        if (!entree) { repondre(twimlReponseAnnonce({ digits: "" })); return; } // pont redemarre : on ne met pas en relation a l'aveugle
        console.log(`[transfert] la personne appelee decroche, message chuchote sid=${sid}`);
        repondre(twimlAnnonce({
          motif: entree.motif,
          appelant: entree.from,
          reponseUrl: `https://${req.headers.host}/transfert/reponse?appel=${encodeURIComponent(sid)}`,
          langue: entree.langue,
        }));
        return;
      }
      if (path === "/transfert/reponse") {
        const digits = String(post.Digits || "");
        if (entree && digits === "1") entree.accepte = true;
        console.log(`[transfert] touche « ${digits || "aucune"} » ${digits === "1" ? "-> mise en relation" : "-> appel non pris"} sid=${sid}`);
        repondre(twimlReponseAnnonce({ digits, langue: entree?.langue }));
        return;
      }

      // /apres-transfert
      const statut = String(post.DialCallStatus || "");
      const duree = Number(post.DialCallDuration || 0) || 0;
      const reglage = entree?.reglage || { nom: TRANSFERT_NOM, confirmation: false, siPasDeReponse: "message" };
      const issue = issueTransfert({ statut, duree, confirmation: reglage.confirmation, accepte: Boolean(entree?.accepte) });
      // L'appelant a raccroche pendant la sonnerie : Twilio rappelle l'action avec CallStatus=completed, et ignore le
      // TwiML rendu. Pas de reprise possible, l'alerte part tout de suite (relecture du 02/10/2026).
      const appelantParti = String(post.CallStatus || "") === "completed";
      const reprendra = issue !== "pris" && Boolean(entree) && reglage.siPasDeReponse === "agent" && !appelantParti;
      console.log(`[transfert] fin statut=${statut} issue=${issue} duree=${duree}s${appelantParti ? " appelant parti" : ""}${reprendra ? " -> l'agent reprend" : ""} sid=${sid}`);
      repondre(twimlApresTransfert({
        issue,
        nom: reglage.nom,
        langue: entree?.langue,
        repriseStreamUrl: reprendra ? `wss://${req.headers.host}/twilio` : "",
        parametres: entree ? { from: entree.from, to: entree.to, callSid: sid } : {},
      }));

      // Le compte rendu part APRES la reponse a Twilio : il ne doit pas faire attendre l'appelant.
      if (entree) {
        entree.issue = issue;
        entree.secondes = duree;
        entree.actionRecue = true;
        clearTimeout(entree.surveillance);
        if (reprendra) {
          // La reprise doit se connecter dans les secondes qui viennent ; sinon (appelant parti entre-temps, Twilio
          // qui n'execute pas le <Connect>), l'alerte part quand meme et l'entree est oubliee.
          entree.minuteurReprise = setTimeout(() => {
            if (entree.repriseConnectee) return;
            console.log(`[transfert] la reprise ne s'est pas connectee : alerte envoyee quand meme sid=${sid}`);
            ecrireCompteRendu(sid, entree, { alerte: texteARappeler({ issue, nom: reglage.nom, motif: entree.motif, langue: entree.langue }) })
              .finally(() => registreTransferts.retirer(sid));
          }, 20000);
        }
        // Reprise par l'agent : l'alerte partira a la fin de la reprise, avec le message qu'il aura pris.
        await ecrireCompteRendu(sid, entree, {
          issue,
          secondes: duree,
          alerte: issue !== "pris" && !reprendra
            ? texteARappeler({ issue, nom: reglage.nom, motif: entree.motif, langue: entree.langue, raccroche: appelantParti })
            : "",
        });
        if (!reprendra) registreTransferts.retirer(sid);
      } else if (issue !== "pris" && pizzeria && !dalevozActif) {
        // Pont sans Dale Voz redemarre pendant le transfert : l'equipe doit quand meme rappeler.
        pizzeria.runAsync("transmettre_message", {
          motif: `Voulait parler à ${TRANSFERT_NOM || "un humain"}, transfert sans réponse (${statut || "inconnu"})`,
        }, { callSid: sid || null, from: frPhone(post.From) });
      }
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("voice-reception-bridge ok");
});
const wss = new WebSocketServer({ server, path: "/twilio" });

wss.on("connection", (twilio, requete) => {
  // LE MOTEUR DE CET APPEL (07/11/2026, lib/moteur-appel.js) : celui du service (CERVEAU) jusqu'a ce que l'agent Dale
  // Voz soit connu, puis celui que l'agent a choisi dans la console (`sessionDV.oral`), voir appliquerMoteurDeLAgent.
  // Memes noms que les anciennes constantes du module : tout le code de l'appel suit le moteur de l'appel.
  let CERVEAU_ELEVEN = CERVEAU_ELEVEN_SERVICE;
  let CERVEAU_OPENAI = CERVEAU_OPENAI_SERVICE;
  let MOTEUR_COMPAT = CERVEAU_OPENAI || CERVEAU_ELEVEN;
  let ANTICIPATION_MS = anticipationMs(CERVEAU_ELEVEN);
  let REPONSE_IGNOREE_MS = reponseIgnoreeMs(CERVEAU_ELEVEN);
  let voixElevenAppel = ELEVEN_REALTIME_VOIX;   // voix d'Eleven Realtime (Naturelle)
  let modeleElevenAppel = ELEVEN_REALTIME_MODEL;
  let modeleOpenaiAppel = OPENAI_REALTIME_MODEL;
  // VOIX ECO (20/11/2026) : gpt-realtime-mini parle de sa propre voix. Reglage mesure sur la branche
  // feat/openai-realtime-mini (6 vrais appels) : reponse sur la transcription gpt-4o-transcribe, sans anticipation
  // (sur le son, scenario rate 3 fois sur 3 ; sur le texte, 3 sur 3 justes en 2,7 s). Ces trois valeurs sont donc
  // PAR APPEL : celles du service, remplacees pour un agent en Eco (OPENAI_TRANSCRIPTION_ECO, REPONSE_SUR_TEXTE_ECO).
  let voixOpenaiAppel = OPENAI_VOIX;
  let transcriptionAppel = OPENAI_TRANSCRIPTION;
  let reponseSurTexteAppel = REPONSE_SUR_TEXTE;
  let AGENT_LANG = AGENT_LANG_SERVICE;          // langue de transcription : celle de la session de l'agent
  // Eleven Realtime glisse des balises de jeu dans le texte de ses reponses (« [friendly] Pourriez-vous... ») : elles
  // n'appartiennent ni au dialogue, ni au recap, ni aux detecteurs de phrase.
  const sansBalises = (s) => (CERVEAU_ELEVEN ? sansBalisesEleven(s) : s);
  // La session Eleven de CET appel : modele, voix et langue de l'agent quand il les a choisis.
  const sessionEleven = (o = {}) => configSessionEleven({ modele: modeleElevenAppel, voix: voixElevenAppel, langue: AGENT_LANG, ...o });
  const hotePont = requete?.headers?.host || ""; // pour l'adresse de fin de transfert
  let streamSid = null;
  let callSid = null;
  let fromNumber = null;
  let toNumber = null;    // numero APPELE : c'est lui qui designe l'agent Dale Voz
  let canalDV = null;     // { tenantId, agentSlug, locale... } quand le numero est rattache
  let sessionDV = null;   // instructions, voix et outils de la version publiee de l'agent
  // LA PRISE DE COMMANDE PAR DALE VOZ (17/09/2026) : quand la console l'a confiee a la plateforme, la
  // session publiee porte les outils de commande ET le contexte du restaurant (heure, pause, ruptures,
  // carte). Le profil local `pizzeria` s'efface alors : ni ses outils, ni sa carte, ni son contexte.
  const commandesParDaleVoz = () => Boolean(sessionDV?.tools?.some((t) => t.name === "enregistrer_commande"));
  // LE PROFIL LOCAL `pizzeria` NE VAUT QUE SANS DALE VOZ (02/10/2026). Il s'allumait pour TOUT agent Dale Voz sans
  // prise de commande : le premier autre client branche sur ce pont aurait recu la carte et les outils de Palazzo.
  // Palazzo lui-meme ne s'en sert plus (prise de commande par Dale Voz, « carte=non » dans ses journaux) ; il reste
  // le repli quand la plateforme est injoignable (pas de session chargee).
  const profilPizzeria = () => Boolean(pizzeria) && !sessionDV;
  let commandeEnregistreeDV = false; // pour la garde de cloture, une commande par appel
  let sessionIdDV = null; // fil Dale Voz, cree a l'ecriture de l'appel
  let bargeIn = BARGE_IN_DEFAUT; // regle par l'agent Dale Voz (settings.telephone.couperLaParole) des que la session est chargee
  const debutAppelMs = Date.now();
  let grok = null;
  let grokReady = false;
  const dialog = []; // { who: 'Client' | 'Agent', msg }
  let userBuf = "";
  let agentBuf = "";
  let finalized = false;
  let endRequested = false;
  let endReason = "raccroche par le client";
  let closingSaid = false;
  let clientApresCloture = false; // le client a repris la parole depuis la phrase de cloture (voir AU_REVOIR_RE)
  let checkedIn = false;
  let closeTriggered = false;
  let greetRetry = 0;
  let lastCallerMs = Date.now();
  let pendingCalls = [];   // appels d'outils de la reponse en cours, traites en response.done
  let relancesOutils = 0;  // relances apres outil depuis le dernier tour client
  let finDeTourMs = FIN_DE_TOUR_MS;                 // remplace par le reglage de l'agent Dale Voz a l'ouverture
  let relanceOutilDemandee = false, reponseApresOutil = false; // la relance de suite ne vaut qu'apres un outil
  let clotureVerifiee = false; // garde « commande annoncee sans enregistrement » : une seule consigne par appel
  let messageTransmisSansReponse = false; // garde « pas de raccrochage juste apres transmettre_message »
  // RENDEZ-VOUS A FIXER (02/10/2026) : la demande de rappel prise par l'agent faute de creneau (outil demander_rappel
  // de Dale Voz). Elle part avec l'ecriture de l'appel, pour que l'alerte porte le lien vers la conversation.
  let rappelRdv = "";
  // CE QUE L'AGENT A DIT (17/09/2026, demande de la plateforme) : Dale Voz verifie que le recapitulatif DIT couvre la
  // commande avant de l'enregistrer. repliqueEnCours = ce que l'agent a dit en entier depuis la derniere parole du
  // client ; repliqueAvantClient = ce qu'il avait dit juste avant elle, envoye en appel.replique aux outils de commande.
  let repliqueEnCours = "", repliqueAvantClient = "";
  let recapTs = 0, clientApresRecap = false; // garde « pas d'enregistrement sans recapitulatif suivi d'une reponse du client »
  let audioReponseOctets = 0, debutReponseMs = 0; // audio mu-law envoye a Twilio pour la reponse en cours (8000 octets = 1 s)
  let premierSon = false, finParoleClientMs = 0; // mesure de la latence percue par l'appelant
  let reponseCoupee = 0;                        // reponse dont l'audio restant est jete
  // Eleven (21/10/2026, appel de Coq chez Chiara) : apres une coupure de parole il cree parfois, tout seul, des reponses que
  // le pont n'a pas demandees ; l'une d'elles a appele end_call sans un mot et raccroche au nez du client.
  let derniereCoupureMs = 0, reponseSpontanee = false;
  let auRevoirComplet = false;                  // le dernier mot entendu de l'agent etait un au revoir ENTIER, et le client n'a rien dit depuis
  let endCallRefuse = false;
  let parleSelonGrok = false;                   // entre speech_started et speech_stopped
  let entenduSurAgent = false, voixMaxTour = 0, coupeCeTour = false; // pour le journal « son bref ignore »
  let accueilProtegeJusqua = Infinity;          // rien ne se coupe avant le premier son, puis l'annonce de l'IA
  const voixFenetre = new Array(Math.max(1, Math.round(FENETRE_VOIX_MS / 20))).fill(0); // ms de voix par paquet de 20 ms
  let voixFenetreIdx = 0, voixRecenteMs = 0;
  const sonHisto = [0, 0, 0, 0, 0, 0];         // niveaux de la voix du client par paquet : <150 <300 <600 <1200 <2400 >=2400
  const sonHistoAgent = [0, 0, 0, 0, 0, 0];    // les memes, seulement pendant que l'agent est audible : l'echo d'une ligne se voit ici
  // HORODATAGE RELATIF (16/09/2026) : Railway regroupe les lignes de journal et leur donne parfois la meme
  // heure a plusieurs secondes d'ecart, ce qui rendait illisible l'ordre reel des evenements d'un tour.
  const t = () => `t+${((Date.now() - debutAppelMs) / 1000).toFixed(2)}`;
  let audioEnvoyeMs = 0;                        // audio du client envoye a Grok : a comparer au audio_start_ms de ses evenements
  const typesVus = new Set();
  // Tours decides par le pont (voir TOURS_PAR_LE_PONT).
  let generation = false, generationDemandeeA = 0; // Grok genere une reponse : la voix du client est retenue
  let reponseActive = false;                    // entre response.created et response.done
  let retenue = [];                             // paquets PCM retenus pendant la generation
  let tour = null;                              // prise de parole en cours : { debut, voixMs, derniereVoix, coupe }
  // Fin de tour par modele (voir EOT_MODELE) : un fil separe qui ecoute tout l'appel et repond « il a fini »
  // bien avant le filet. `eotFini` compte les tours qu'il a conclus, pour le bilan de fin d'appel.
  const eot = EOT_MODELE && TOURS_PAR_LE_PONT
    ? creerFinDeTour({ cadenceMs: EOT_CADENCE_MS, surErreur: (m) => console.log(`[eot] fil en erreur : ${m} sid=${callSid}`) })
    : null;
  let eotFini = 0;
  const preroll = [];
  let tourEnAttente = false;                    // prise de parole finie pendant une generation ou des outils
  let outilsEnCours = false;
  let attenteCreation = false, creationDemandeeA = 0; // response.create envoye apres un commit, response.created pas encore recu
  // Transcription finale du client pas encore rendue par Grok (voir ATTENTE_TEXTE_MS) : tampons envoyes sans accuse
  // (input_audio_buffer.committed), puis, par message, le nombre d'envois accuses qui attendent leur texte final.
  // Un message peut etre envoye deux fois (anticipation annulee, la suite de la phrase s'y ajoute) : ses finales
  // se comptent, et un doublon (meme texte que la finale precedente du message) ne compte pas.
  let commitsSansAccuse = 0, reponseDifferee = null;
  const finalesAttendues = new Map(), derniereFinale = new Map();
  const surTexte = () => CERVEAU_OPENAI && reponseSurTexteAppel && TOURS_PAR_LE_PONT; // voir REPONSE_SUR_TEXTE
  const attendreLeTexte = () => surTexte() || (!MOTEUR_COMPAT && TOURS_PAR_LE_PONT && ATTENTE_TEXTE_MS > 0);
  // Reponse sur le texte : les messages du client (son) envoyes depuis la derniere reponse, et leur transcription
  // finale. Ils sont remplaces par UN message texte juste avant la demande de reponse.
  let sonsClient = [];
  const textesClient = new Map();
  let voixDuTour = 0; // voix du tour envoye en dernier (voir texteFinalRecu)
  function remplacerSonParTexte() {
    const ids = sonsClient.filter((id) => itemsAjoutes.has(id));
    const texte = ids.map((id) => (textesClient.get(id) || "").trim()).filter(Boolean).join(" ");
    sonsClient = [];
    if (!ids.length || !texte || !(grok && grok.readyState === WebSocket.OPEN)) return;
    for (const id of ids) supprimerElement(id);
    grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: texte }] } }));
    console.log(`[texte] la reponse part sur la transcription (${ids.length} son${ids.length > 1 ? "s" : ""} remplace${ids.length > 1 ? "s" : ""}) : « ${texte.slice(0, 160)} » ${t()} sid=${callSid}`);
  }
  const texteClientEnAttente = () => commitsSansAccuse > 0 || finalesAttendues.size > 0;
  // « Mmm » d'attente (voir MMM_APRES_MS) : fin de parole du client dont la reponse n'a encore rien fait entendre,
  // fin de lecture du « Mmm » (pas de coupure de parole dessus), son pret pour la voix de cet appel.
  let attenteDepuis = 0, mmmJusqua = 0, mmmAvantReponse = false;
  // Ambiance de salle (voir AMBIANCE) : l'objet est construit apres le chargement de la fiche de l'agent,
  // puisque le choix peut venir de Dale Voz. Null = pas de fond sur cet appel.
  let ambiance = null;
  // Doublure (voir HEDGE_APRES_MS) : seconde session Grok, curseur de synchronisation sur `dialog`, tour en
  // cours de doublage, et compteurs pour le compte rendu de fin d'appel.
  let doublure = null, doublureSyncIdx = 0, doublureTour = 0, doublureGagnees = 0, doublureDemandees = 0;
  // Ce que Dale Voz doit savoir pour payer la minute au prix du moteur qui a parle (26/10/2026) : le modele de la
  // session et si une doublure a tourne (elle double le cout). Envoye a la fin de l'appel, voir enregistrerAppel.
  let modeleAppel = null, doublureOuverte = false, reponsesLues = 0;
  // CONSOMMATION REELLE DE L'APPEL (20/11/2026, repris de feat/openai-realtime-mini) : jetons de chaque `response.done`
  // et de chaque transcription, ecrits en une ligne `[usage]` a la fin de l'appel, pour chiffrer la minute reelle.
  const usageAppel = { reponses: 0, in_texte: 0, in_audio: 0, cache_texte: 0, cache_audio: 0, out_texte: 0, out_audio: 0, tr_secondes: 0, tr_in: 0, tr_out: 0, transcriptions: 0 };
  function cumulerUsage(u) {
    if (!u || typeof u !== "object") return;
    const di = u.input_token_details || {}, cd = di.cached_tokens_details || {}, dout = u.output_token_details || {};
    usageAppel.reponses++;
    usageAppel.in_texte += di.text_tokens || 0; usageAppel.in_audio += di.audio_tokens || 0;
    usageAppel.cache_texte += cd.text_tokens || 0; usageAppel.cache_audio += cd.audio_tokens || 0;
    usageAppel.out_texte += dout.text_tokens || 0; usageAppel.out_audio += dout.audio_tokens || 0;
  }
  function cumulerUsageTranscription(u) {
    if (!u || typeof u !== "object") return;
    usageAppel.transcriptions++;
    if (u.type === "duration") usageAppel.tr_secondes += Number(u.seconds) || 0;
    else { usageAppel.tr_in += u.input_tokens || 0; usageAppel.tr_out += u.output_tokens || 0; }
  }
  let doublureGagnante = false; // la reponse en cours est jouee par la doublure, pas par la primaire
  let resteAudioDoublure = Buffer.alloc(0); // octet impair en attente, comme pour la primaire
  let primaireJetee = 0;                    // n° de la reponse de la primaire dont le son ne doit plus partir
  let primaireASolder = 0;                  // n° de la reponse doublee que la primaire n'a pas encore finie
  let itemsReponse = [];                    // elements ajoutes par la reponse en cours de la primaire (hors client)
  let finDoublureEnAttente = null;          // fin du tour de la doublure, en attente de la primaire soldee
  // Lecture ElevenLabs (voir LECTURE_ELEVEN) : un flux par reponse, pour la primaire et pour la doublure. La voix
  // de Grok est gardee de cote pendant la reponse en cours, pour le secours (`lectureEnEchec`).
  // `let` depuis le 07/11/2026 : refaites par appliquerMoteurDeLAgent quand l'agent a choisi son moteur et sa voix.
  const journalLecture = { log: (m) => console.log(`${m.trimEnd()} ${t()} sid=${callSid}`) };
  let lecture = LECTURE_ELEVEN && !CERVEAU_ELEVEN ? creerLectureEleven(LECTURE_ELEVEN, journalLecture) : null;
  // CERVEAU=eleven : le modele parle lui-meme, mais sa session met ~5 s a etre prete (session.update de la consigne). Avec
  // LECTURE=elevenlabs, la synthese ElevenLabs ne sert QU'A L'ACCUEIL (pre-enregistre, voir lancerAccueilEnregistre).
  let lectureAccueil = CERVEAU_ELEVEN && LECTURE_ELEVEN ? creerLectureEleven(LECTURE_ELEVEN, journalLecture) : null;
  // Le moteur et la voix choisis pour l'agent dans Dale Voz (`sessionDV.oral`), appliques des que la session est lue,
  // avant l'accueil et le jeton. Sans choix : rien ne change, le service decide (CERVEAU).
  function appliquerMoteurDeLAgent() {
    const m = moteurDeLAppel({
      oral: sessionDV?.oral,
      service: { eleven: CERVEAU_ELEVEN_SERVICE, openai: CERVEAU_OPENAI_SERVICE },
      env: process.env,
      soldeEleven: soldeElevenAvecCache(),
    });
    if (m.source === "service") return;
    if (m.raison) console.error(`[cerveau] choix de l'agent non suivi (${m.raison}) : Grok pour cet appel ${t()} sid=${callSid}`);
    const langue = typeof sessionDV?.locale === "string" && /^[a-z]{2}/i.test(sessionDV.locale) ? sessionDV.locale.slice(0, 2).toLowerCase() : null;
    // Voix `null` = celle de la ligne (envLectureDeLAppel retombe sur ELEVEN_VOIX du service).
    const cfg = m.famille === "grok" || m.voixNative ? null : configLectureEleven(envLectureDeLAppel(process.env, m.famille === "eleven" ? m.voixEleven : m.voixLecture, langue));
    CERVEAU_ELEVEN = m.famille === "eleven";
    // OpenAI parle avec sa lecture ElevenLabs (Reactive), ou de sa propre voix (Eco, `voixNative`).
    CERVEAU_OPENAI = m.famille === "openai" && (Boolean(cfg) || Boolean(m.voixNative));
    MOTEUR_COMPAT = CERVEAU_ELEVEN || CERVEAU_OPENAI;
    ANTICIPATION_MS = anticipationMs(CERVEAU_ELEVEN || Boolean(m.voixNative));
    if (CERVEAU_OPENAI && m.voixNative) {
      voixOpenaiAppel = m.voixNative;
      transcriptionAppel = process.env.OPENAI_TRANSCRIPTION_ECO || "gpt-4o-transcribe";
      reponseSurTexteAppel = (process.env.REPONSE_SUR_TEXTE_ECO ?? "1") === "1";
    }
    REPONSE_IGNOREE_MS = reponseIgnoreeMs(CERVEAU_ELEVEN);
    if (langue) AGENT_LANG = langue;
    if (CERVEAU_ELEVEN) { if (m.voixEleven) voixElevenAppel = m.voixEleven; if (m.modele) modeleElevenAppel = m.modele; }
    if (CERVEAU_OPENAI) modeleOpenaiAppel = m.modele;
    lecture = cfg && !CERVEAU_ELEVEN ? creerLectureEleven(cfg, journalLecture) : null;
    lectureAccueil = cfg && CERVEAU_ELEVEN ? creerLectureEleven(cfg, journalLecture) : null;
    console.log(`[cerveau] appel : ${CERVEAU_ELEVEN ? `eleven ${modeleElevenAppel} voix ${voixElevenAppel}` : CERVEAU_OPENAI ? (m.voixNative ? `openai ${modeleOpenaiAppel} voix native ${voixOpenaiAppel}, transcription ${transcriptionAppel}${reponseSurTexteAppel ? ", reponse sur le texte" : ""}` : `openai ${modeleOpenaiAppel} lu par ${cfg?.voix}`) : "grok"} (choisi pour l'agent${m.raison ? ", repli" : ""}) langue ${AGENT_LANG} ${t()} sid=${callSid}`);
  }
  // Eleven injoignable a l'ouverture (jeton refuse) : l'appel part sur Grok au lieu de rester muet.
  function basculerSurGrok() {
    CERVEAU_ELEVEN = false;
    CERVEAU_OPENAI = false;
    MOTEUR_COMPAT = false;
    ANTICIPATION_MS = anticipationMs(false);
    REPONSE_IGNOREE_MS = reponseIgnoreeMs(false);
    lecture = null;
  }
  let redireApresEchec = 0;                 // reponse ecrite par OpenAI dont ElevenLabs n'a rien dit (voir terminerReponse)
  let lectureEnEchec = false;              // ElevenLabs a lache sur cet appel : voix de Grok jusqu'a la fin
  let fluxPrimaire = null, fluxDoublure = null;
  let voixGrokGardee = [];                  // ulaw de Grok de la reponse en cours, pour le secours
  const lectureActive = () => Boolean(lecture) && !lectureEnEchec;
  // GROK REDIT SA DERNIERE REPONSE quand on lui demande une reponse SANS nouvelle entree (banc
  // `banc-parades-pics.mjs avide` : premiere demande a vide ignoree en silence, seconde repetee mot pour mot).
  // Le pont valide un tour des que le client a fait assez de bruit, or un « mmm » ou un souffle ne cree AUCUN
  // message chez Grok (cf. REPONSE_IGNOREE_MS) : la reponse qui suit est alors la precedente, redite.
  // `entreeNouvelle` dit qu'il y a bien de quoi repondre : une transcription du client non vide, un resultat
  // d'outil, ou une consigne poussee par le pont. Faux au moment ou un tour est valide, vrai des que la
  // transcription arrive (~400 ms apres le commit, soit avant le premier son, qui vient a 0,6-1,4 s).
  let entreeNouvelle = true;                // l'accueil n'a pas d'entree et ne doit pas etre bloque
  // ⚠ Un « mmm » dit juste apres une phrase s'AJOUTE au meme message chez Grok (meme `item_id`, cf. le piege du
  // commit qui ne ferme pas le message) : son texte a l'air neuf alors que le message a deja servi. La garde
  // suit donc l'IDENTIFIANT du message du client, pas son contenu.
  let dernierItemClient = "", itemClientConsomme = "";
  let retenueRedite = [];                   // son garde le temps de savoir si cette reponse est une redite
  let retenueDepuis = 0;                    // debut de cette retenue
  let rediteTranchee = false;               // une fois par reponse
  let sonMmm = null;
  // Reponse anticipee (voir ANTICIPATION_MS) : { tour, etat "demandee" | "creee" | "finie", annulee, annuleeA, voixDepuis,
  // audio (mu-law retenu jusqu'a la fin du tour), pretA, fin (response.done differe), items (de la reponse), closingAvant, depuis }
  let anticipation = null;
  const itemsAjoutes = new Set(); // elements reellement crees chez Grok : on n'efface que ceux-la
  let suppressionsEnCours = 0;
  const niveaux = new Float32Array(250);        // 5 s de niveaux : plancher de bruit de la ligne
  let niveauxIdx = 0, niveauxN = 0, seuilVoix = SEUIL_SON_RMS, seuilCalculeA = 0, seuilMax = SEUIL_SON_RMS;
  let toursValides = 0, toursIgnores = 0;
  // RELANCE DE SUITE (16/09/2026, appel de Coq) : « Oui, vingt-deux heures est possible. » et plus rien. La reponse
  // ne posait pas de question, le client attendait l'etape suivante, l'agent attendait le client : 5 s de blanc,
  // puis 4,4 s de Grok sur « Très bien », et Coq a raccroche. Apres une reponse sans question, si le client se tait
  // RELANCE_SUITE_MS une fois la lecture finie, l'agent enchaine. Une seule fois par tour du client.
  let attenteSuite = null, relanceSuiteFaite = false;
  let respSeq = 0;         // numero de la reponse en cours : le mark "agentdone" d'une reponse finie ne doit pas rouvrir l'ecoute pendant la suivante
  // FIN DE LECTURE ESTIMEE (16/09/2026) : chaque octet mu-law envoye a Twilio dure 1/8000 s. Le compte a rebours
  // du silence part de la fin REELLE de ce que Lea dit, pas du dernier mot du client : une reponse de 15 s
  // declenchait « Allo, vous etes toujours la ? » juste apres sa derniere phrase.
  let finLecture = 0;
  // ERREUR TWILIO 31924 (16/09/2026) : trois appels de Jacky coupes net pendant que Lea parlait, « Stream -
  // Websocket - Protocol Error ». Un delta audio de Grok peut arriver avec un nombre IMPAIR d'octets : le
  // dernier octet etait perdu (echantillons decales ensuite) et un delta d'un octet donnait un media VIDE.
  // On garde l'octet orphelin pour le delta suivant et on n'envoie jamais de charge vide.
  let resteAudio = Buffer.alloc(0);
  let mediasVides = 0;
  // TRANSFERT (16/09/2026) : null, puis { etat, motif, filet }. « annonce » : l'outil est appele, l'agent
  // dit sa phrase ; « attente » : la phrase est generee, on attend que Twilio ait fini de la jouer (mark
  // "transfert") ; « lance » : l'appel est bascule chez Twilio, le flux va se fermer.
  let transfert = null;
  // Le reglage du transfert pour CET appel (agent Dale Voz, sinon variables du pont) et les identifiants Twilio
  // qui permettent de basculer l'appel. Calcules a l'ouverture, une fois la fiche de l'agent chargee.
  let reglageT = null, identifiantsT = null;
  let annonceTransfert = null; // { texte, ulaw } : « Je vous passe Lorenzo, ne quittez pas. », pre-enregistree au decroche
  let annonceAInjecter = "";   // l'annonce jouee par le pont, a ecrire dans la conversation du modele apres les outils
  // REPRISE APRES UN TRANSFERT SANS REPONSE (02/10/2026) : cette connexion reprend un appel que personne n'a pris
  // (parametre « reprise » du flux). L'entree du registre porte le reglage, le fil Dale Voz et la conversation.
  let reprise = null;
  let agentSpeaking = false, agentSpeakingSince = 0; // half-duplex anti-echo : tant que Dany parle (jusqu'a la fin de lecture Twilio, signalee par le mark "agentdone"), on ne renvoie PAS l'audio a Grok, sinon son propre echo declenche un faux tour et il enchaine les questions

  // Raccroche proprement : on laisse jouer l'audio de cloture deja envoye a Twilio (mark),
  // puis on ferme le flux Twilio -> Twilio termine l'appel -> twilio.on("close") -> finalize() -> recap.
  // Le debut de chaque reponse est RETENU tant qu'il peut encore etre un mot parasite (voir PARASITE_RE), un ou deux
  // jetons, puis part a la lecture d'un bloc : une reponse qui n'est QUE ce mot n'est jamais dite (terminerReponse).
  let tamponParasite = { seq: -1, texte: "", libere: true };
  let parasitesDeSuite = 0;
  // RELECTURE UNIQUE (voir lib/relecture.js) : une premiere relecture de l'email a ete DITE. Tant que la fenetre est
  // ouverte, chaque reponse part a la lecture avec un temps de retard (partSure) et une deuxieme relecture n'est
  // jamais lue : RELECTURE_UNIQUE part a sa place (remplacerRelecture), et terminerReponse remplace l'historique.
  let relecture = { dite: false, ouverte: false, questions: 0 }; // questions sur l'email deja entendues
  let relectureRemplacee = 0, texteRemplace = ""; // reponse remplacee, et ce qui a reellement ete lu pour elle
  function remplacerRelecture() {
    const b = tamponParasite;
    relectureRemplacee = respSeq;
    const deja = b.texte.slice(0, b.envoye).trim(); // « D'accord. » deja lu avant l'annonce
    texteRemplace = `${deja} ${RELECTURE_UNIQUE}`.trim();
    if (fluxPrimaire?.marque === respSeq && !fluxPrimaire.fini) fluxPrimaire.texte((deja ? " " : "") + RELECTURE_UNIQUE);
    console.log(`[relecture] reponse n°${respSeq} : nouvelle question ou relecture sur l'email jamais lue, « ${RELECTURE_UNIQUE} » a la place ${t()} sid=${callSid}`);
  }
  function envoyerTexteLecture(delta) {
    if (tamponParasite.seq !== respSeq) tamponParasite = { seq: respSeq, texte: "", libere: false, envoye: 0, garde: Boolean(RELECTURE_UNIQUE) && relecture.ouverte };
    if (relectureRemplacee === respSeq) return; // relecture remplacee : la suite de son texte n'est jamais lue
    if (tamponParasite.garde) {
      const b = tamponParasite;
      b.texte += delta;
      if (estRelecture(b.texte) || estQuestionEmail(b.texte)) { remplacerRelecture(); return; }
      if (peutEtreParasite(b.texte)) return;
      const n = partSure(b.texte.slice(b.envoye));
      if (n > 0) { fluxPrimaire.texte(b.texte.slice(b.envoye, b.envoye + n)); b.envoye += n; }
      return;
    }
    if (tamponParasite.libere) { fluxPrimaire.texte(delta); return; }
    tamponParasite.texte += delta;
    if (peutEtreParasite(tamponParasite.texte)) return;
    tamponParasite.libere = true;
    fluxPrimaire.texte(tamponParasite.texte);
  }
  function libererTamponLecture() {
    if (tamponParasite.seq !== respSeq || relectureRemplacee === respSeq) return;
    if (tamponParasite.garde) { // fenetre de la relecture unique : le reste retenu part, ou la reponse est remplacee
      const b = tamponParasite;
      if (estRelecture(b.texte) || estQuestionEmail(b.texte)) { remplacerRelecture(); return; }
      const reste = b.texte.slice(b.envoye);
      b.envoye = b.texte.length;
      if (reste.trim() && !PARASITE_RE.test(b.texte.trim()) && fluxPrimaire?.marque === respSeq && !fluxPrimaire.fini) fluxPrimaire.texte(reste);
      return;
    }
    if (tamponParasite.libere) return;
    tamponParasite.libere = true;
    const t = tamponParasite.texte;
    if (t.trim() && !PARASITE_RE.test(t.trim()) && fluxPrimaire?.marque === respSeq && !fluxPrimaire.fini) fluxPrimaire.texte(t);
  }
  // La phrase de cloture vient d'etre dite : le client n'a pas encore repris la parole depuis.
  function noterCloture() { if (!closingSaid) clientApresCloture = false; closingSaid = true; }
  // Au revoir apres la cloture (voir AU_REVOIR_RE). Appelee a la fin d'une reponse, primaire ou doublure, une fois
  // toute sa voix livree a Twilio : le mark « hangup » passe derriere l'au revoir, qui est entendu en entier.
  // `clientAvant` est lu AVANT le validerTour de fin de reponse, sinon la cloture elle-meme raccrocherait quand le
  // client a parle pendant qu'elle se generait. Une relance apres outil (« C'est ajouté, total 32 euros. Bonne
  // soirée ! ») ou apres un message transmis garde l'ancien filet de 8 s : le client doit pouvoir corriger.
  function raccrocherSiAuRevoir(phrase, { clientAvant, attenteClient, coupee, apresOutil, outils, question }) {
    if (endRequested || finalized || transfert || !closingSaid || !clientAvant) return;
    if (attenteClient || coupee || apresOutil || outils || question || messageTransmisSansReponse) return;
    if (!phrase || !AU_REVOIR_RE.test(phrase) || /\?/.test(phrase)) return;
    console.log(`[call] au revoir apres la cloture : raccrochage a la fin de la lecture ${t()} sid=${callSid}`);
    requestHangup("au revoir");
  }
  let filetRaccrochage = null;
  function requestHangup(reason) {
    if (endRequested || finalized) return;
    endRequested = true;
    endReason = reason;
    console.log(`[call] hangup (${reason}) sid=${callSid}`);
    if (streamSid) { try { twilio.send(JSON.stringify({ event: "mark", streamSid, mark: { name: "hangup" } })); } catch {} }
    // Filet si Twilio ne renvoie pas le mark, compte depuis la FIN DE LECTURE prevue : un au revoir de 8 s livre
    // d'un coup a Twilio etait coupe par un filet de 7 s compte depuis la demande.
    filetRaccrochage = setTimeout(() => { try { twilio.close(); } catch {} }, Math.max(0, finLecture - Date.now()) + 7000);
  }

  // Le client parle vraiment par-dessus l'agent : on vide la file Twilio et on jette la suite de la reponse
  // en cours. Plus de response.cancel : la doc xAI le dit non supporte, il ne rendait qu'une erreur.
  function couperAgent(sonMs) {
    if (finalized) return;
    // Le client coupe l'au revoir (« attendez ! ») : il a encore quelque chose a dire, on ne raccroche plus.
    // Le mark « hangup » que Twilio rend au clear est ignore tant qu'aucun raccrochage n'est demande.
    if (endRequested && endReason === "au revoir") {
      endRequested = false; endReason = "raccroche par le client"; clearTimeout(filetRaccrochage);
      console.log(`[call] au revoir coupe par le client : raccrochage annule ${t()} sid=${callSid}`);
    }
    if (streamSid) { try { twilio.send(JSON.stringify({ event: "clear", streamSid })); } catch {} }
    finLecture = Date.now();
    reponseCoupee = respSeq;
    if (doublure?.occupee) doublure.abandonner("le client a coupe");
    fluxPrimaire?.couper(); fluxDoublure?.couper(); voixGrokGardee = [];
    pushAgent();
    agentSpeaking = false;
    console.log(`[turn] client coupe l'agent (reponse n°${respSeq}, ${Math.round(sonMs)} ms de voix) ${t()} sid=${callSid}`);
    derniereCoupureMs = Date.now();
    // Eleven cadence sa voix en temps reel : sans arret, la reponse coupee dure encore plusieurs secondes cote modele, la voix du
    // client reste retenue d'autant (banc du 20/10 : audio total 33 s) et le response.create suivant est refuse.
    if (CERVEAU_ELEVEN) arreterReponseModele();
  }
  // Arrete la reponse que le modele est en train de dire. Eleven Realtime : `response.cancel` relance une reponse qui reste
  // ouverte, `output_audio_buffer.clear` arrete celle-ci en ~200 ms (response.done « cancelled ») sans rien relancer.
  function arreterReponseModele() {
    if (!(grok && grok.readyState === WebSocket.OPEN)) return;
    grok.send(JSON.stringify({ type: CERVEAU_ELEVEN ? "output_audio_buffer.clear" : "response.cancel" }));
  }

  // Appele a chaque paquet du client (et, en mode grok, au debut de parole signale par Grok). En mode pont, le
  // client parle tant qu'une prise de parole est ouverte : Grok n'entend rien pendant qu'il genere, il ne peut
  // donc plus confirmer, et la fenetre de voix (seuil adapte au bruit de la ligne) suffit.
  function verifierCoupure() {
    if (!bargeIn || finalized || !(TOURS_PAR_LE_PONT ? tour : parleSelonGrok)) return;
    const maintenant = Date.now();
    if (maintenant >= finLecture || maintenant < accueilProtegeJusqua) return; // rien d'audible, ou l'annonce de l'IA
    if (maintenant < mmmJusqua) return; // parler sur le « Mmm » d'attente ne jette pas la reponse qui arrive
    entenduSurAgent = true;
    if (voixRecenteMs > voixMaxTour) voixMaxTour = voixRecenteMs;
    if (voixRecenteMs >= PAROLE_COUPURE_MS && reponseCoupee !== respSeq) {
      coupeCeTour = true;
      if (tour) tour.coupe = true;
      couperAgent(voixRecenteMs);
    }
  }

  // ---- Tours decides par le pont ----
  function envoyerAGrok(paquets) {
    if (!(grok && grok.readyState === WebSocket.OPEN && grokReady)) return;
    for (const p of paquets) {
      if (generation) { retenue.push(p); continue; } // Grok abandonnerait la reponse qu'il genere
      // OpenAI recoit du mu-law (audio/pcmu), Grok du PCM : le pont travaille en PCM 8 kHz, on reconvertit.
      const charge = MOTEUR_COMPAT ? pcm16ToUlaw8k(p, GROK_RATE) : p;
      grok.send(JSON.stringify({ type: "input_audio_buffer.append", audio: charge.toString("base64") }));
      audioEnvoyeMs += (p.length / 2 / GROK_RATE) * 1000;
    }
  }
  function lacherRetenue() {
    const paquets = retenue;
    retenue = [];
    envoyerAGrok(paquets);
  }
  function marquerGeneration() {
    generation = true;
    generationDemandeeA = Date.now();
  }
  function demanderReponse() {
    if (!(grok && grok.readyState === WebSocket.OPEN)) return;
    marquerGeneration();
    rappelerFinDeQuestion();
    attenteCreation = true; creationDemandeeA = Date.now();
    creerReponse();
  }
  // La demande de reponse part, ou attend la transcription finale du client (voir ATTENTE_TEXTE_MS). Tout
  // response.create qui suit un tour du client passe par ici, relance apres outils comprise.
  function creerReponse() {
    if (attendreLeTexte() && texteClientEnAttente()) {
      if (!reponseDifferee) reponseDifferee = { depuis: Date.now(), minuteur: setTimeout(() => envoyerReponseDifferee("plafond"), surTexte() ? ATTENTE_TEXTE_OPENAI_MS : ATTENTE_TEXTE_MS) };
      return;
    }
    if (surTexte()) remplacerSonParTexte(); // transcription deja la (ou relance apres outil : rien a remplacer)
    grok.send(JSON.stringify({ type: "response.create" }));
  }
  // Texte final du client recu. Grok va repondre de lui-meme (voir ATTENTE_TEXTE_MS) : la demande du pont ne part
  // qu'en secours, ATTENTE_SECOURS_MS plus tard, si response.created n'est pas venu entre-temps. Texte vide : aucun
  // mot, pas de demande, le chien de garde (REPONSE_IGNOREE_MS depuis la demande) relache la voix comme avant.
  function texteFinalRecu(texte) {
    if (!reponseDifferee) return;
    // Reponse sur le texte : tout le texte du tour compte (une phrase reprise apres une anticipation annulee fait deux
    // messages), et OpenAI ne repond jamais de lui-meme : la demande part tout de suite, sur le texte.
    if (surTexte()) {
      texte = sonsClient.map((id) => (textesClient.get(id) || "").trim()).filter(Boolean).join(" ");
      if (texte) { envoyerReponseDifferee("texte final"); return; }
      // Transcription VIDE d'une vraie phrase (assez de voix) : elle recoit quand meme une reponse, sur le son comme
      // avant, plutot qu'un blanc jusqu'a la relance. Un clic ou un souffle (peu de voix) reste sans reponse.
      if (attenteCreation && voixDuTour >= VOIX_SANS_TEXTE_MS) { envoyerReponseDifferee(`sur le son, transcription vide pour ${Math.round(voixDuTour)} ms de voix`); return; }
    }
    if (!String(texte || "").trim()) {
      // Tour du client : le chien de garde soldera. Relance apres outils (pas de chien de garde) : elle part, sinon
      // le resultat de l'outil ne serait jamais dit.
      if (attenteCreation) abandonnerReponseDifferee(); else envoyerReponseDifferee("texte vide, relance d'outil");
      return;
    }
    clearTimeout(reponseDifferee.minuteur);
    reponseDifferee.minuteur = setTimeout(() => envoyerReponseDifferee("secours apres le texte"), ATTENTE_SECOURS_MS);
  }
  function envoyerReponseDifferee(pourquoi) {
    const d = reponseDifferee;
    if (!d) return;
    clearTimeout(d.minuteur);
    reponseDifferee = null;
    const sansAccuse = commitsSansAccuse > 0;
    // Plafond atteint : ce qui n'est pas arrive n'arrivera plus (tampon vide refuse, transcription perdue).
    if (pourquoi === "plafond") abandonnerAttenteTexte();
    console.log(`[tour] reponse demandee apres ${Date.now() - d.depuis} ms d'attente du texte du client (${pourquoi}${sansAccuse ? ", tampon jamais accuse" : ""}) ${t()} sid=${callSid}`);
    if (!(grok && grok.readyState === WebSocket.OPEN)) return;
    // Tampon jamais accuse : sans doute un tour sans parole, que Grok ignorera. Le chien de garde garde alors l'heure
    // de la demande initiale, sinon la voix du client resterait retenue REPONSE_IGNOREE_MS de plus que le plafond.
    if (attenteCreation && !sansAccuse) creationDemandeeA = Date.now();
    // Reponse sur le texte : au plafond, la transcription n'est pas venue, la reponse part sur le son (comme avant).
    if (surTexte()) { if (pourquoi === "plafond" || pourquoi.startsWith("sur le son")) sonsClient = []; else remplacerSonParTexte(); }
    grok.send(JSON.stringify({ type: "response.create" }));
  }
  function abandonnerAttenteTexte() {
    commitsSansAccuse = 0; finalesAttendues.clear();
  }
  // Une demande retenue qui ne doit plus partir (refus de Grok, anticipation annulee, fin d'appel).
  function abandonnerReponseDifferee() {
    if (!reponseDifferee) return false;
    clearTimeout(reponseDifferee.minuteur);
    reponseDifferee = null;
    return true;
  }
  // Grok a ignore la demande (tour sans mot reconnu) : la voix retenue repart, rien n'attend plus.
  function reponseIgnoree() {
    attenteCreation = false;
    attenteDepuis = 0; // aucune reponse ne vient : pas de « Mmm »
    if (reponseAnticipee === -1) reponseAnticipee = 0;
    console.log(`[tour] Grok n'a pas cree la reponse en ${Date.now() - creationDemandeeA} ms (aucun mot reconnu ?), la voix du client repart ${t()} sid=${callSid}`);
    if (anticipation) {
      const a = anticipation;
      if (a.annulee) { finirAnnulation(null); return; }
      // Rien n'a ete cree, donc rien a effacer. Le tour n'avait pas de mot : a sa fin, il sera ignore,
      // sauf si de la vraie voix suit (sansMot garde la voix mesuree a ce moment-la).
      anticipation = null;
      a.tour.sansMot = a.tour.voixMs;
      toursValides--;
    }
    generation = false; reponseActive = false;
    lacherRetenue();
    if (tourEnAttente && !tour) { validerTour(); demanderReponse(); }
  }

  // UNE REPONSE BREVE N'EST PAS UN BRUIT (09/10/2026, appel de Coq) : « C'est ça » dit vite et bas au telephone ne
  // compte que 120 ms au-dessus du bruit de fond, et le plancher de 150 ms le jetait : Dany ne reagissait pas, il a
  // fallu repeter. Quand le son commence apres la fin de la voix de l'agent (il attend une reponse), le plancher
  // descend a PLANCHER_REPONSE_MS, et c'est la transcription de Grok qui tranche : un bruit sans mot n'a pas de
  // reponse (voir texteFinalRecu, puis reponseIgnoree). Grok seul ; OpenAI repond sur le son, un clic le ferait parler.
  // Seulement quand l'agent ATTEND : il a deja parle (avant l'accueil, finLecture vaut 0 et un clic au decroche
  // passerait), il a fini, et rien ne se prepare (pendant une generation ou des outils, un « hm » ferait une
  // seconde reponse et bloquerait le raccroche).
  // Eleven decide comme Grok sur la transcription (un tour sans mot n'a pas de reponse, voir REDITE_ATTENTE_MS) : meme plancher bas.
  // Chez Chiara un « oui » de 120 ms de voix etait jete (plancher de 150 ms) et le client a du le repeter apres 7 s de silence.
  const plancherVoix = (tr) => (!CERVEAU_OPENAI && PLANCHER_REPONSE_MS > 0 && respSeq > 0 && finLecture > 0 && tr.debut >= finLecture
    && !generation && !outilsEnCours && !tourEnAttente ? PLANCHER_REPONSE_MS : 150);
  // ---- Reponse anticipee (voir ANTICIPATION_MS) ----
  const sansMot = (tr) => tr.sansMot !== undefined && tr.voixMs - tr.sansMot < ANNULATION_VOIX_MS;
  let reponseAnticipee = 0, anticipeePreteA = 0; // pour le journal de latence de la reponse confirmee
  // Seul un tour que finDuTour validerait est anticipe, et jamais pendant que l'agent est audible.
  function peutAnticiper(maintenant) {
    if (!ANTICIPATION_MS || finDeTourMs - ANTICIPATION_MS < 200) return false;
    if (!tour || sansMot(tour) || anticipation || generation || outilsEnCours || tourEnAttente || transfert || endRequested) return false;
    if (!(grok && grok.readyState === WebSocket.OPEN && grokReady)) return false;
    if (maintenant - tour.derniereVoix < ANTICIPATION_MS || maintenant < finLecture) return false;
    const agentContinue = !tour.coupe && finLecture > tour.derniereVoix + 500;
    const voixMinimale = tour.derniereVoix < accueilProtegeJusqua ? PAROLE_ACCUEIL_MS : PAROLE_COUPURE_MS;
    return !(tour.voixMs < plancherVoix(tour) || (agentContinue && (tour.voixMs < voixMinimale || !bargeIn)));
  }
  function lancerAnticipation() {
    anticipation = { tour, etat: "demandee", annulee: false, annuleeA: 0, voixDepuis: 0, audio: [], pretA: 0, fin: null, items: [], closingAvant: closingSaid, clientApresClotureAvant: clientApresCloture, depuis: Date.now() };
    console.log(`[tour] anticipe : ${Math.round(tour.voixMs)} ms de voix, dernier son a t+${((tour.derniereVoix - debutAppelMs) / 1000).toFixed(2)}, reponse lancee ${t()}`);
    validerTour();
    demanderReponse();
  }
  // Fin du tour confirmee : le son deja pret part, et ce qui attendait la fin de la reponse suit.
  function confirmerAnticipation(fini) {
    const a = anticipation;
    anticipation = null;
    retenue = []; // la fin du tour : du silence ou des sons trop brefs pour compter, comme un son ignore
    finParoleClientMs = fini.derniereVoix;
    console.log(`[tour] client : ${Math.round(fini.voixMs)} ms de voix, dernier son a t+${((fini.derniereVoix - debutAppelMs) / 1000).toFixed(2)}, reponse anticipee ${a.etat === "demandee" ? "pas encore creee" : a.audio.length ? "prete" : "en cours"} ${t()}`);
    reponseAnticipee = a.etat === "demandee" ? -1 : respSeq; // -1 : numerotee a sa creation
    anticipeePreteA = a.pretA;
    attenteDepuis = fini.derniereVoix;
    for (const u of a.audio) envoyerSonAgent(u);
    if (a.etat === "finie") terminerReponse(a.fin);
  }
  // Le client reprend : la reponse lancee trop tot est annulee, puis effacee (finirAnnulation).
  function annulerAnticipation(pourquoi) {
    const a = anticipation;
    if (!a || a.annulee) return;
    a.annulee = true;
    a.annuleeA = Date.now();
    toursValides--;
    console.log(`[tour] anticipation annulee : ${pourquoi} ${t()}`);
    fluxPrimaire?.couper(); voixGrokGardee = [];
    if (a.etat === "finie") { finirAnnulation(null); return; }
    // Demande encore retenue (voir ATTENTE_TEXTE_MS) : elle ne part plus, mais Grok repondra DE LUI-MEME au tampon
    // envoye. Sa reponse s'annule donc comme une autre (l'annulation envoyee avant response.created s'y applique).
    // Banc du 09/10 : sans cette annulation, sa reponse etait creee, jamais terminee, et l'agent restait muet.
    if (abandonnerReponseDifferee()) {
      // Reponse sur le texte : la demande n'est jamais partie et OpenAI ne repond pas de lui-meme, rien ne sera cree.
      // On solde tout de suite, sinon la suite de la phrase resterait retenue jusqu'au chien de garde.
      if (surTexte()) { finirAnnulation(null); return; }
      creationDemandeeA = Date.now();
    }
    // Envoye avant response.created, l'annulation s'applique a la reponse des sa creation (banc du 17/09).
    arreterReponseModele();
  }
  function finirAnnulation(e) {
    const a = anticipation;
    anticipation = null;
    if (e) console.log(`[reponse] n°${respSeq} statut=${e.response?.status || "?"} (anticipation annulee) texte=${agentBuf.length}car ${t()} sid=${callSid}`);
    // Grok ne doit garder aucune trace de la reponse lancee trop tot : son message et ses appels d'outil s'effacent.
    // Le message du client, lui, reste : la suite de la phrase s'y ajoute (voir ANTICIPATION_MS).
    const aEffacer = a.items.filter((id) => itemsAjoutes.has(id));
    if (grok && grok.readyState === WebSocket.OPEN) {
      for (const id of aEffacer) { suppressionsEnCours++; grok.send(JSON.stringify({ type: "conversation.item.delete", item_id: id })); }
    }
    pendingCalls = []; agentBuf = ""; closingSaid = a.closingAvant; clientApresCloture = a.clientApresClotureAvant;
    reponseCoupee = respSeq; agentSpeaking = false;
    // La ligne du client reservee avec la phrase partielle : la transcription de la phrase entiere la remplacera.
    if (tourClient && tourClient.idx != null && tourClient.idx === dialog.length - 1 && dialog[tourClient.idx].who === "Client") { dialog.pop(); ligneDuTour.delete(tourClient.n); }
    tourClient = null; userBuf = "";
    memeTourApresAnnulation = true;
    reponseActive = false; generation = false; attenteCreation = false;
    const suite = retenue.length;
    lacherRetenue();
    console.log(`[tour] anticipation effacee (${aEffacer.length} element${aEffacer.length > 1 ? "s" : ""}), la suite de la phrase repart (${(suite * 0.02).toFixed(1)} s) ${t()}`);
    if (tourEnAttente && !tour) { validerTour(); demanderReponse(); }
  }
  // Effacer un element de l'historique de Grok. ⚠ Juste apres `response.done`, xAI repond parfois « Item not found »
  // pour un element qui existe bel et bien (banc du 28/09 : un essai sur deux, le meme effacement passant
  // 300 ms plus tard) : l'element n'est pas encore range. On reessaie donc, trois fois au plus.
  const essaisSuppression = new Map();
  function supprimerElement(id) {
    if (!(grok && grok.readyState === WebSocket.OPEN)) return;
    essaisSuppression.set(id, (essaisSuppression.get(id) || 0) + 1);
    suppressionsEnCours++;
    grok.send(JSON.stringify({ type: "conversation.item.delete", item_id: id }));
  }
  // La reponse doublee de la primaire est finie, et personne ne l'a entendue : ses elements (message, appels
  // d'outil) s'effacent de son historique, et la doublure peut clore le tour en y injectant ce qu'elle a dit.
  function solderPrimaire(e) {
    const marque = primaireASolder;
    primaireASolder = 0;
    const ids = [...new Set([...itemsReponse, ...(e.response?.output || []).map((o) => o?.id)].filter((id) => id && itemsAjoutes.has(id)))];
    for (const id of ids) supprimerElement(id);
    itemsReponse = []; pendingCalls = []; agentBuf = "";
    reponseActive = false;
    console.log(`[doublure] reponse n°${marque} de la primaire finie sans etre jouee (${e.response?.status || "?"}), ${ids.length} element(s) efface(s) ${ids.join(",")} ${t()} sid=${callSid}`);
    const suite = finDoublureEnAttente; finDoublureEnAttente = null;
    if (suite) suite();
  }
  // `response.done` de la primaire (differe tant que la lecture ElevenLabs n'a pas livre toute la voix).
  function finReponseGrok(e) {
    if (anticipation) {
      // Reponse anticipee : annulee, elle s'efface ; finie avant la fin du tour, tout attend la confirmation.
      if (anticipation.annulee) finirAnnulation(e);
      else { anticipation.etat = "finie"; anticipation.fin = e; reponseActive = false; }
      return;
    }
    if (e.response?.status === "cancelled") { // le pont n'annule qu'une anticipation : reliquat d'une annulation deja soldee
      console.log(`[reponse] n°${respSeq} statut=cancelled (reliquat) ${t()} sid=${callSid}`);
      reponseActive = false; generation = false; pendingCalls = []; agentBuf = "";
      lacherRetenue();
      return;
    }
    terminerReponse(e);
  }
  // Tout le son d'une reponse de la primaire passe ici, qu'il vienne de Grok ou d'ElevenLabs : memes gardes,
  // meme retenue pendant une anticipation.
  function livrerSonPrimaire(ulaw, marque = respSeq) {
    if (marque !== respSeq || respSeq === reponseCoupee || respSeq === primaireJetee) return;
    if (anticipation) { // la fin du tour n'est pas confirmee : le son attend
      if (!anticipation.annulee) { if (!anticipation.pretA) anticipation.pretA = Date.now(); anticipation.audio.push(ulaw); }
      return;
    }
    envoyerSonAgent(ulaw);
  }
  function ouvrirLecturePrimaire(marque) {
    let compte = false;
    return lecture.flux(marque, {
      // Une reponse vraiment lue par ElevenLabs (premier son recu) : c'est elle qui coute, pas l'objet de lecture.
      surSon: (u) => { if (!compte) { compte = true; reponsesLues++; } livrerSonPrimaire(u, marque); },
      // SECOURS : ElevenLabs a lache (cle, quota, reseau, delai). Si rien de cette reponse n'a encore ete joue,
      // la voix de Grok gardee de cote part a sa place ; la suite de l'appel reste sur Grok. Au milieu d'une
      // reponse, on ne rejoue rien (le client entendrait le debut deux fois) : la reponse suivante sera en Grok.
      surEchec: ({ octetsLivres, erreur }) => {
        lectureEnEchec = true;
        voixDeSecours(); // cerveau OpenAI : pas de voix de Grok gardee, OpenAI parlera lui-meme des la reponse suivante
        if (CERVEAU_OPENAI && !octetsLivres && marque === respSeq) redireApresEchec = marque; // et redira celle-ci
        const garde = voixGrokGardee; voixGrokGardee = [];
        console.log(`[lecture] ElevenLabs en echec (${erreur}) : voix de Grok jusqu'a la fin de l'appel${octetsLivres ? "" : `, ${(garde.reduce((n, u) => n + u.length, 0) / 8000).toFixed(1)} s de la reponse n°${marque} rejouees`} ${t()} sid=${callSid}`);
        // Jamais la voix de Grok d'une relecture remplacee : c'est la relecture elle-meme.
        if (!octetsLivres && marque === respSeq && relectureRemplacee !== marque) for (const u of garde) livrerSonPrimaire(u, marque);
      },
    });
  }
  // Fin d'une reponse de Grok : journal, queue de silence, outils, relances. Differee pour une reponse anticipee.
  function terminerReponse(e) {
    // Reponse trop courte pour avoir ete tranchee : on la laisse passer plutot que de la perdre.
    if (!rediteTranchee && retenueRedite.length) { rediteTranchee = true; const g = retenueRedite; retenueRedite = []; for (const u of g) envoyerSonAgent(u); }
    rediteTranchee = true;
    // Ce qui vient d'etre dit est consomme : la prochaine reponse aura besoin d'une entree a elle. ⚠ Ne PAS
    // remettre ce drapeau a chaque validation de tour : une anticipation annulee revalide le meme tour, dont la
    // transcription est deja arrivee et ne reviendra pas, et on jetterait une reponse parfaitement legitime.
    // Consommee meme si le client a coupe : il a coupe pour dire autre chose, la prochaine reponse repondra
    // a CETTE nouvelle parole. Sans cela, une reponse coupee laissait son entree disponible et la suivante
    // pouvait la redire (banc : la reponse sur le gluten dite deux fois).
    // RELECTURE UNIQUE : la deuxieme relecture n'a jamais ete lue, sa phrase de remplacement l'a ete. C'est elle que
    // gardent le dialogue (console, recap) et, plus bas, l'historique du modele.
    const relectureJetee = relectureRemplacee === respSeq ? agentBuf.trim() : "";
    if (relectureJetee) agentBuf = texteRemplace;
    if (agentBuf.trim()) consommerEntreeClient();
    const texteReponse = agentBuf;
    // Eleven : l'au revoir a-t-il ete dit en ENTIER (voir end_call dans executerOutils) ? Un au revoir coupe par le client ne compte pas.
    if (texteReponse.trim()) auRevoirComplet = respSeq !== reponseCoupee && AU_REVOIR_ETENDU_RE.test(texteReponse);
    // Lus AVANT tout validerTour de fin de reponse (voir raccrocherSiAuRevoir).
    const clientAvantFin = clientApresCloture, clientEnAttente = TOURS_PAR_LE_PONT && tourEnAttente && !tour;
    // Surveillance des fins avalees : une transcription de Grok qui finit sans ponctuation a perdu son dernier signe,
    // et sa derniere syllabe avec (voir TYPO_COLLEE). Hors reponse coupee par le client, qui s'arrete forcement net.
    if (texteReponse.trim() && respSeq !== reponseCoupee && !/[.?!…»"')\]]\s*$/.test(texteReponse.trim())) {
      console.log(`[coupure] fin avalee probable n°${respSeq} : « …${texteReponse.trim().slice(-70)} » ${t()} sid=${callSid}`);
    }
    // JOURNAL PAR REPONSE (16/09/2026) : une phrase d'accueil de 17 s s'est arretee au milieu chez le client
    // alors que la transcription etait complete, et rien dans le journal ne permettait de dire si Grok avait
    // tronque l'audio ou si la ligne l'avait perdu. Le statut de Grok, ses details, les secondes d'audio
    // reellement envoyees a Twilio et la duree de generation le disent en une ligne.
    const r = e.response || {};
    console.log(`[reponse] n°${respSeq} statut=${r.status || "?"}${r.status_details ? " " + JSON.stringify(r.status_details).slice(0, 200) : ""} audio=${(audioReponseOctets / 8000).toFixed(1)}s generee_en=${((Date.now() - debutReponseMs) / 1000).toFixed(1)}s texte=${texteReponse.length}car${pendingCalls.length ? " outils=" + pendingCalls.map((c) => c.name).join(",") : ""}${r.usage ? " usage=" + JSON.stringify(r.usage).slice(0, 800) : ""} ${t()} sid=${callSid}`); // 800 : le detail d'OpenAI (cache, audio) sert a chiffrer l'appel
    // La doublure parle a la place de cette reponse : c'est SON `finie` qui cloturera le tour, quand son texte
    // aura ete injecte dans la primaire. Jusque-la, la generation reste ouverte et le client attend.
    if (doublureGagnante) { reponseActive = false; return; }
    if (TOURS_PAR_LE_PONT) { reponseActive = false; generation = false; lacherRetenue(); } // Grok peut de nouveau entendre le client
    // Une reponse coupee par le client n'a pas ete entendue en entier : elle ne compte pas comme dite.
    if (texteReponse.trim() && respSeq !== reponseCoupee && !PARASITE_RE.test(texteReponse.trim())) repliqueEnCours = `${repliqueEnCours} ${texteReponse.trim()}`.trim().slice(-4000);
    // Fenetre de la relecture unique : ouverte par la premiere relecture de l'EMAIL entendue, meme en partie (le
    // client qui dit « non » sur la fin de « c'est bien ça » la coupe), fermee par la question de la ville, par un
    // remplacement ou par la cloture. Pas armee si la ville a deja ete demandee : le remplacement la redemanderait.
    if (RELECTURE_UNIQUE && lectureActive() && texteReponse.trim() && !PARASITE_RE.test(texteReponse.trim())) {
      const entendue = respSeq !== reponseCoupee || audioReponseOctets > 0;
      if (relecture.ouverte) {
        if (relectureJetee || closingSaid || (respSeq !== reponseCoupee && parleDeLaVille(texteReponse))) {
          relecture.ouverte = false;
          console.log(`[relecture] fenetre fermee apres la reponse n°${respSeq} ${t()} sid=${callSid}`);
        }
      } else if (!relecture.dite && entendue && estQuestionEmail(texteReponse) && ++relecture.questions >= 2) {
        // Au plus DEUX questions sur l'email (la demande, puis une relecture ou une relance) : la suivante est remplacee.
        const villeDemandee = dialog.some((l) => l.who === "Agent" && parleDeLaVille(l.msg));
        relecture = { dite: true, ouverte: !villeDemandee, questions: relecture.questions };
        console.log(`[relecture] deuxieme question sur l'email entendue (reponse n°${respSeq}${respSeq === reponseCoupee ? ", coupee" : ""}) : ${villeDemandee ? "ville deja demandee, garde non armee" : "la suivante sera remplacee"} ${t()} sid=${callSid}`);
      }
    }
    // Etat du dialogue avant cette reponse : si elle n'a jamais ete dite (secours ci-dessous), on le restaure tel quel
    // (pushLine peut l'avoir fusionnee avec la ligne precedente de l'agent, une comparaison de texte la manquerait).
    const dialogueAvant = { n: dialog.length, msg: dialog[dialog.length - 1]?.msg };
    pushAgent();
    if (RECAP_RE.test(texteReponse) || (/euro/i.test(texteReponse) && /\?/.test(texteReponse))) { recapTs = Date.now(); clientApresRecap = false; }
    // Dany a fini de GENERER, mais Twilio joue encore l'audio en file. On rouvre l'ecoute seulement au mark "agentdone"
    // (renvoye par Twilio quand la lecture est vraiment finie), pas maintenant, sinon on capte la fin de son propre audio.
    // QUEUE DE SILENCE (17/09/2026, appel de Coq) : « À quelle heure souhaitez-vous la retir… ». Ni coupure du
    // pont ni parole du client : l'audio de Grok s'arrete sur la derniere syllabe, sans aucun silence apres
    // (energie encore forte dans ses 150 dernieres ms, banc du 17/09), et la fin se perd sur le trajet
    // telephonique. 300 ms de silence derriere chaque reponse laissent a la ligne le temps de la jouer.
    if (streamSid && audioReponseOctets > 0 && respSeq !== reponseCoupee && twilio.readyState === WebSocket.OPEN) {
      const silence = Buffer.alloc(2400, 0xff); // mu-law 0xFF = zero, 300 ms a 8 kHz
      envoyerMedia(silence, { sousVoix: false });
      finLecture = Math.max(finLecture, Date.now()) + 300;
    }
    if (streamSid) twilio.send(JSON.stringify({ event: "mark", streamSid, mark: { name: `agentdone:${respSeq}` } }));
    const calls = pendingCalls.splice(0);
    const phrase = texteReponse.trim();
    // Seulement une reponse de relance apres outil : la transcription de Grok omet souvent le « ? » final
    // (« Que désirez-vous commander »), et la relance partait a tort sur une vraie question.
    // Question reconnue meme sans « ? » : « À quelle heure souhaitez-vous la retirer » faisait partir la relance,
    // et l'agent enchainait sur une autre question (« Quelle pizza désirez-vous ? ») avant la reponse.
    // Les deux dernieres phrases : l'agent ajoute maintenant « Je vous écoute. » apres sa question.
    const deuxDernieres = phrase.split(/(?<=[.!?…])\s+/).slice(-2).map((p) => p.trim());
    const estQuestion = deuxDernieres.some((p) => /\?/.test(p)
      || /-(vous|je|tu|il|elle|on|nous|ils|elles)\b/i.test(p)
      || /^(quel|quelle|quels|quelles|combien|comment|où|quand|pourquoi|est-ce|qu'est-ce|à quel|a quel|pour quel|c'est pour quel|que (désirez|souhaitez|voulez|prenez)|dites-moi)/i.test(p));
    attenteSuite = TOURS_PAR_LE_PONT && reponseApresOutil && !calls.length && phrase && !estQuestion && !closingSaid && !closeTriggered && !relanceSuiteFaite ? { respSeq } : null;
    // Plus rien n'arrive pour ce tour (ni outil, ni reponse a un tour en attente) : pas de « Mmm » apres coup.
    if (!calls.length && !(TOURS_PAR_LE_PONT && tourEnAttente && !tour)) attenteDepuis = 0;
    // SECOURS, cerveau OpenAI : ElevenLabs a lache avant le premier son de cette reponse, qu'OpenAI n'a ecrite qu'en
    // texte. Personne ne l'a dite : on la lui fait dire de sa propre voix. Sans cela le client attendait la relance
    // dans le blanc (banc de panne forcee de Dany, 01/10/2026 : accueil entendu a 15,7 s au lieu de 2 s).
    // ⚠ Une consigne « redis exactement : … » se lit chez OpenAI comme une demande de l'utilisateur (« D'accord, je
    // vais le dire exactement… ») : on efface la reponse muette et on la fait REGENERER, en audio cette fois.
    // RÉPONSE PARASITE (voir lib/parasite.js) : jamais dite (son texte a été retenu), effacée, et redemandée. Deux
    // fois de suite au plus : au-delà, on ne boucle pas ; un tour du client en attente est alors traité, sinon
    // l'appel resterait muet, sans relance ni raccroché de secours (contrôle de sortie du 09/10/2026).
    if (PARASITE_RE.test(phrase) && respSeq !== reponseCoupee && grok?.readyState === WebSocket.OPEN) {
      dialog.length = dialogueAvant.n;
      if (dialogueAvant.n && dialog[dialogueAvant.n - 1]) dialog[dialogueAvant.n - 1].msg = dialogueAvant.msg;
      if (calls.length) {
        // Avec des appels d'outil : seul le message parasite s'efface (ni le récap ni l'historique ne le gardent),
        // les outils s'exécutent normalement et leur relance fera la vraie réponse.
        const messages = (e.response?.output || []).filter((o) => o?.type === "message" && itemsAjoutes.has(o.id)).map((o) => o.id);
        for (const id of messages) supprimerElement(id);
        console.log(`[parasite] reponse n°${respSeq} a outils : message « ${phrase} » efface ${t()} sid=${callSid}`);
      } else {
        const ids = [...new Set([...itemsReponse, ...(e.response?.output || []).map((o) => o?.id)].filter((id) => id && itemsAjoutes.has(id)))];
        for (const id of ids) supprimerElement(id);
        parasitesDeSuite++;
        console.log(`[parasite] reponse n°${respSeq} reduite a « ${phrase} », jamais dite${parasitesDeSuite <= 2 ? " : redemandee" : " : abandonnee"} ${t()} sid=${callSid}`);
        if (parasitesDeSuite <= 2) { entreeNouvelle = true; demanderReponse(); }
        else if (TOURS_PAR_LE_PONT && tourEnAttente && !tour) { validerTour(); demanderReponse(); }
        return;
      }
    } else if (phrase) parasitesDeSuite = 0;
    // Une relecture remplacee n'est jamais regeneree : ce serait la relecture, dite cette fois par la voix d'OpenAI.
    if (redireApresEchec === respSeq && relectureRemplacee !== respSeq && !calls.length && phrase && audioReponseOctets === 0 && respSeq !== reponseCoupee && grok?.readyState === WebSocket.OPEN) {
      redireApresEchec = 0;
      const ids = [...new Set([...itemsReponse, ...(e.response?.output || []).map((o) => o?.id)].filter((id) => id && itemsAjoutes.has(id)))];
      for (const id of ids) supprimerElement(id); // avec nouvel essai sur « Item not found »
      dialog.length = dialogueAvant.n;
      if (dialogueAvant.n && dialog[dialogueAvant.n - 1]) dialog[dialogueAvant.n - 1].msg = dialogueAvant.msg;
      console.log(`[lecture] reponse n°${respSeq} jamais dite (${ids.length} element${ids.length > 1 ? "s" : ""} efface${ids.length > 1 ? "s" : ""}) : OpenAI la regenere de sa voix ${t()} sid=${callSid}`);
      // La reponse muette a consomme l'entree du client : sans ceci, la garde anti-redite (Palazzo) jetterait la
      // regeneration. demanderReponse pose aussi le filet d'une reponse jamais creee.
      entreeNouvelle = true;
      demanderReponse();
      return;
    }
    // La phrase d'annonce du transfert vient d'etre DITE : on attend que Twilio l'ait jouee, puis on bascule.
    // Apres le secours ci-dessus, et pas avant (02/10/2026) : une annonce qu'ElevenLabs n'a jamais lue est
    // regeneree, et basculer sur sa fin muette aurait coupe l'appel avant que le client l'entende.
    // RELECTURE UNIQUE : l'historique du modele doit dire ce qui a ete DIT, pas la relecture jetee. Sinon il croirait
    // avoir relu l'adresse, attendrait un oui, et prendrait la ville du client pour une correction de l'email.
    // L'effacement de la relecture n'est pas garanti (xAI repond parfois « Item not found » quatre fois de suite,
    // banc du 15/10 sur une reponse anticipee) : une note systeme dit ce qui s'est passe, que l'effacement ait pris
    // ou non, puis la phrase reellement lue entre comme sa reponse. Les effacements reussis sont journalises a part
    // (« conversation.item.deleted »).
    if (relectureJetee && grok?.readyState === WebSocket.OPEN) {
      const ids = [...new Set([...itemsReponse, ...(e.response?.output || []).filter((o) => o?.type === "message").map((o) => o.id)].filter((id) => id && itemsAjoutes.has(id)))];
      for (const id of ids) supprimerElement(id);
      const note = `Note du standard : ta dernière réponse (une nouvelle question ou relecture sur l'adresse mail) n'a PAS été prononcée. L'appelant a seulement entendu : « ${texteRemplace} ». L'adresse est notée telle que tu l'as comprise : ne la relis plus, ne la fais plus épeler et ne la redemande plus. Continue à partir de la réponse de l'appelant.`;
      try {
        grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text: note }] } }));
        grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: texteRemplace }] } }));
      } catch {}
      console.log(`[relecture] reponse n°${respSeq} : « ${relectureJetee.slice(0, 200)} » jetee, effacement demande pour ${ids.length} element${ids.length > 1 ? "s" : ""}, note et phrase lue injectees ${t()} sid=${callSid}`);
    }
    if (!calls.length && transfert && transfert.etat === "annonce") preparerTransfert();
    if (calls.length) runTools(calls).catch((err) => console.error("[outil] echec du cycle", err));
    else if (TOURS_PAR_LE_PONT && tourEnAttente && !tour) { validerTour(); demanderReponse(); } // le client a parle pendant la generation
    else if ((profilPizzeria() || commandesParDaleVoz()) && !clotureVerifiee) {
      const consigne = commandesParDaleVoz()
        ? consigneClotureCommande(texteReponse, { outils: calls.map((c) => c.name), dejaEnregistree: commandeEnregistreeDV })
        : pizzeria.consigneCloture(texteReponse, { callSid, outils: calls.map((c) => c.name) });
      if (consigne) {
        clotureVerifiee = true; closingSaid = false;
        console.log(`[garde] commande annoncee sans enregistrement sid=${callSid}`);
        dialog.push({ who: "Garde", msg: "commande annoncée sans enregistrement, consigne renvoyée" });
        promptGrok(consigne);
      }
    }
    if (closeTriggered && !endRequested) requestHangup("cloture polie");
    // terminerReponse n'arrive qu'une fois toute la voix livree a Twilio, ElevenLabs compris.
    raccrocherSiAuRevoir(phrase, { clientAvant: clientAvantFin, attenteClient: clientEnAttente, coupee: respSeq === reponseCoupee,
      apresOutil: reponseApresOutil, outils: calls.length > 0, question: estQuestion });
  }
  // Le client attend et rien ne sort encore : « Mmm… » (voir MMM_APRES_MS). Joue une fois par tour du client,
  // par paquets de 100 ms, et compte comme audible pour la fin de lecture.
  function jouerMmm(maintenant) {
    const depuis = maintenant - attenteDepuis;
    attenteDepuis = 0;
    if (!sonMmm || !streamSid || twilio.readyState !== WebSocket.OPEN) return;
    for (let o = 0; o < sonMmm.length; o += 800) {
      envoyerMedia(sonMmm.subarray(o, o + 800));
    }
    finLecture = Math.max(finLecture, maintenant) + (sonMmm.length / 8000) * 1000;
    mmmJusqua = finLecture;
    mmmAvantReponse = true;
    console.log(`[attente] « ${MMM_TEXTE} » ${depuis} ms apres la fin de parole du client ${t()} sid=${callSid}`);
  }
  // POINT DE PASSAGE UNIQUE de tout l'audio sortant. C'est ici, et nulle part ailleurs, que l'ambiance
  // se pose sous ce qui part : la voix de l'agent, sa queue de silence, le « Mmm ». Le fond doit etre
  // MELANGE et non envoye a cote, parce que cet audio-la est deverse dans la file de Twilio sans
  // cadencement temps reel : un fond envoye separement arriverait decale de toute la file d'attente.
  //   sousVoix = true  -> l'ambiance est posee plus bas (AMBIANCE_RATIO_VOIX), pour ne pas encombrer la voix
  //   sousVoix = false -> niveau plein, pour un silence ou un blanc
  function envoyerMedia(ulaw, { sousVoix = true } = {}) {
    if (!streamSid || twilio.readyState !== WebSocket.OPEN) return;
    const charge = ambiance ? ambiance.melanger(ulaw, { sousVoix }) : ulaw;
    twilio.send(JSON.stringify({ event: "media", streamSid, media: { payload: charge.toString("base64") } }));
  }
  // Le fond seul, quand rien d'autre ne part : c'est ce qui remplit les blancs, au rythme reel des paquets
  // entrants. Ne touche NI finLecture NI attenteDepuis : ce fond n'est pas la parole de l'agent, il ne rend
  // le pont ni sourd ni occupe, et la vraie reponse passe devant sans rien avoir a purger.
  function jouerAmbiance(octets) {
    if (!ambiance || !streamSid || twilio.readyState !== WebSocket.OPEN) return;
    const n = Math.min(octets, 800);
    twilio.send(JSON.stringify({ event: "media", streamSid, media: { payload: ambiance.paquet(n).toString("base64") } }));
  }
  // ---- Doublure (voir HEDGE_APRES_MS et lib/doublure.js) ----
  // Les deux sessions doivent avoir le meme historique, et une seule entend le client. `dialog` est deja la
  // transcription ordonnee de l'appel : on y avance un curseur et on pousse dans la doublure ce qu'elle n'a pas
  // encore. Paresseux et sans trou, meme sur les tours ou elle n'a pas ete sollicitee.
  function synchroniserDoublure() {
    if (!doublure) return;
    // La ligne du tour en cours n'est remplie qu'a l'arrivee de la transcription : on ne pousse que ce qui est dit.
    while (doublureSyncIdx < dialog.length) {
      const l = dialog[doublureSyncIdx];
      if (!l.msg || !l.msg.trim()) { if (doublureSyncIdx < dialog.length - 1) { doublureSyncIdx++; continue; } break; }
      if (l.who === "Client") doublure.client(l.msg);
      else if (l.who === "Agent") doublure.agent(l.msg);
      doublureSyncIdx++;
    }
  }
  // La primaire est muette depuis trop longtemps : on demande la meme reponse a la doublure.
  function demanderDoublure(maintenant) {
    if (!doublure || !doublure.prete || doublure.occupee) return;
    synchroniserDoublure();
    if (!doublure.demander(respSeq)) return;
    doublureTour = respSeq;
    doublureDemandees++;
    console.log(`[doublure] demandee pour la reponse n°${respSeq}, muette depuis ${maintenant - debutReponseMs} ms ${t()} sid=${callSid}`);
  }
  // La doublure a parle la premiere : sa reponse devient LA reponse. On jette celle de la primaire (rien n'en
  // a ete entendu, elle n'a pas sorti un octet) et on lui fera dire le texte de la doublure a la fin du tour,
  // pour qu'elle ne le redise pas au tour suivant.
  function doublurePrendLaMain() {
    if (doublureGagnante) return true;
    if (premierSon || audioReponseOctets > 0) return false; // la primaire a parle la premiere
    // Lecture ElevenLabs : la course se joue sur le TEXTE, puisque c'est lui qui part a la synthese.
    if (lectureActive() && fluxPrimaire?.marque === respSeq && fluxPrimaire.texteRecu) return false;
    doublureGagnante = true;
    fluxPrimaire?.couper(); voixGrokGardee = [];
    doublureGagnees++;
    // Les deltas de la primaire sont jetes a partir d'ici. ⚠ NE PAS se servir de `reponseCoupee` pour ca : il
    // sert aussi de garde a la coupure de parole (`reponseCoupee !== respSeq`), et le client ne pouvait alors
    // plus couper une reponse doublee. Appel de controle du 17/09 : « Très bien, je vous rappellerai » n'a rien
    // arrete, la file Twilio n'a pas ete purgee, et la fin de la doublure s'est melee a la reponse suivante.
    primaireJetee = respSeq;
    // ⚠ PLUS D'ANNULATION (28/09/2026). Annulee avant d'avoir rien produit, la reponse de la primaire laissait le
    // message du client OUVERT chez xAI : la parole suivante s'y ajoutait au lieu d'ouvrir un nouveau message,
    // AVANT la reponse injectee de la doublure. Grok voyait alors une conversation qui finissait deja par sa
    // reponse, et redisait la precedente (appel de controle du 28/09 : « Et vous fermez à quelle heure ? »
    // colle a la question sur les pizzas, redite jetee, 7 s de silence ; rejoue au banc, en voix Grok aussi).
    // La primaire finit donc sa reponse sans etre entendue, puis on l'efface de son historique (solderPrimaire).
    primaireASolder = respSeq;
    agentBuf = "";                            // son texte n'a pas ete dit
    // La primaire ne sait pas encore ce que la doublure est en train de dire : elle ne le saura qu'a la fin,
    // quand on le lui injectera. Tant que ce n'est pas fait, le client ne doit pas lui arriver, sinon elle
    // repond a la question suivante SANS avoir la reponse precedente et redit tout (constate au banc : la
    // liste des pizzas au jambon dite deux fois). `generation` retient deja l'audio du client pour ca.
    marquerGeneration();
    console.log(`[doublure] prend la main sur la reponse n°${respSeq}, ${Date.now() - debutReponseMs} ms apres sa creation ${t()} sid=${callSid}`);
    return true;
  }
  function ouvrirDoublure({ modele, vitesse, effort, sessionInstructions, outils }) {
    doublure = creerDoublure({
      cle: XAI_API_KEY,
      modele,
      etiquette: `sid=${callSid}`,
      eleven: CERVEAU_ELEVEN ? { cle: process.env.ELEVENLABS_API_KEY, base: ELEVEN_REALTIME_URL, session: sessionEleven({ jeton: true }) } : null,
      config: CERVEAU_ELEVEN ? sessionEleven({ instructions: sessionInstructions, tools: outilsPourOpenAI(outils) }) : {
        instructions: sessionInstructions,
        ...(outils.length ? { tools: outils, tool_choice: "auto" } : {}),
        voice: sessionDV?.voice || GROK_VOICE,
        reasoning: { effort },
        audio: {
          input: { format: { type: "audio/pcm", rate: GROK_RATE }, turn_detection: null },
          output: { format: { type: "audio/pcm", rate: GROK_RATE }, speed: vitesse },
        },
      },
      sur: {
        // Lecture ElevenLabs : la doublure est lue comme la primaire, a partir de son texte ; sa voix est jetee.
        texte: (delta, tourDoublure) => {
          if (!lectureActive()) return;
          if (tourDoublure.marque !== respSeq || tourDoublure.outil) return;
          if (reponseCoupee === respSeq) return;
          if (!doublurePrendLaMain()) return;
          if (!fluxDoublure || fluxDoublure.marque !== tourDoublure.marque) {
            fluxDoublure?.couper();
            const marque = tourDoublure.marque;
            fluxDoublure = lecture.flux(marque, {
              surSon: (u) => { if (marque === respSeq && reponseCoupee !== marque) envoyerSonAgent(u); },
              surEchec: () => { lectureEnEchec = true; voixDeSecours(); console.log(`[lecture] ElevenLabs en echec : voix de Grok jusqu'a la fin de l'appel ${t()} sid=${callSid}`); },
            });
          }
          fluxDoublure.texte(delta);
        },
        son: (pcm, tourDoublure) => {
          if (lectureActive()) return;
          // Le tour a change (le client a repris, la primaire a fini) : ce son n'a plus lieu d'etre.
          if (tourDoublure.marque !== respSeq || tourDoublure.outil) return;
          if (reponseCoupee === respSeq) return; // le client a coupe : la suite ne part plus, comme pour la primaire
          if (!doublurePrendLaMain()) return;
          if (MOTEUR_COMPAT) { envoyerSonAgent(pcm); return; } // deja en mu-law 8 kHz (audio/pcmu)
          const brut = Buffer.concat([resteAudioDoublure, pcm]);
          const pair = brut.length - (brut.length % 2);
          resteAudioDoublure = Buffer.from(brut.subarray(pair));
          if (pair === 0) return;
          const ulaw = pcm16ToUlaw8k(Buffer.from(brut.subarray(0, pair)), GROK_RATE);
          if (ulaw.length) envoyerSonAgent(ulaw);
        },
        outil: (nom, tourDoublure) => {
          console.log(`[doublure] abandonnee : elle demande l'outil ${nom} (reponse n°${tourDoublure.marque}) ${t()} sid=${callSid}`);
          doublure.abandonner("outil demande");
        },
        finie: (statut, tourDoublure) => {
          // Lecture ElevenLabs : le tour ne se clot qu'une fois tout son texte lu, sinon la queue de silence et
          // le mark de fin partiraient AVANT la voix (meme raison que pour la primaire, voir response.done).
          const f = fluxDoublure;
          if (f && f.marque === tourDoublure.marque && !f.fini) {
            f.fin();
            if (!f.fini) { f.quandFini(() => finDoublure(statut, tourDoublure)); return; }
          }
          finDoublure(statut, tourDoublure);
        },
      },
    });
    doublure.ouvrir().then((ok) => { if (!ok) doublure = null; else doublureOuverte = true; });
    function finDoublure(statut, tourDoublure) {
      resteAudioDoublure = Buffer.alloc(0);
      if (!doublureGagnante || tourDoublure.marque !== respSeq) return;
      // La primaire genere encore sa reponse doublee : on ne rend la main (et l'oreille) qu'une fois qu'elle l'a
      // finie et qu'elle est effacee, sinon le client lui parlerait pendant qu'elle genere. Filet a 6 s : au-dela,
      // on l'annule quand meme plutot que de laisser le client sans reponse.
      if (primaireASolder === tourDoublure.marque) {
        const marque = tourDoublure.marque;
        finDoublureEnAttente = () => finDoublure(statut, tourDoublure);
        setTimeout(() => {
          if (primaireASolder !== marque || !finDoublureEnAttente) return;
          console.log(`[doublure] la primaire n'a pas fini la reponse n°${marque} en 6 s : annulee ${t()} sid=${callSid}`);
          try { arreterReponseModele(); } catch {}
          primaireASolder = 0;
          const suite = finDoublureEnAttente; finDoublureEnAttente = null;
          suite();
        }, 6000);
        return;
      }
      // Ce que la doublure a dit doit devenir l'historique de la PRIMAIRE, sinon elle le redirait au tour
      // suivant. L'injection en role assistant est acceptee et relue fidelement (banc du 17/09). La
      // doublure, elle, le recevra par le curseur sur `dialog` : ne pas le lui poser deux fois.
      const texte = (tourDoublure.texte || "").trim();
      if (texte) {
        try { grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: texte }] } })); } catch {}
        pushLine("Agent", texte);
        consommerEntreeClient(); // la doublure a repondu : l'entree du tour est consommee, coupee ou non
        // Coupee par le client : le tour n'a pas ete entendu en entier, il ne compte pas comme dit (meme
        // regle que pour la primaire, cf. terminerReponse).
        if (reponseCoupee !== tourDoublure.marque) {
          repliqueEnCours = `${repliqueEnCours} ${texte}`.trim().slice(-4000);
          if (CLOSING_RE.test(texte)) noterCloture();
        }
      }
      console.log(`[doublure] reponse n°${tourDoublure.marque} finie (${statut}), ${texte.length} car${reponseCoupee === tourDoublure.marque ? ", coupee par le client" : ""}${texte ? ` : « ${texte.slice(0, 120)} »` : ""} ${t()} sid=${callSid}`);
      // Fin du tour, maintenant que la primaire sait ce qui a ete dit : elle peut de nouveau entendre le
      // client, et repondre a ce qu'il a dit pendant que la doublure parlait.
      doublureGagnante = false;
      generation = false;
      lacherRetenue();
      // ⚠⚠ La queue de silence ET le mark de fin de lecture sont d'ordinaire poses par terminerReponse,
      // que la doublure court-circuite. Sans la queue, la derniere syllabe de sa reponse se perd sur la
      // ligne ; sans le mark, un pont en DEMI-DUPLEX reste sourd jusqu'a son filet (12 s de blanc mesurees
      // sur un vrai appel de Dany). Il faut donc les refaire ici, a l'identique.
      if (streamSid && audioReponseOctets > 0 && reponseCoupee !== tourDoublure.marque && twilio.readyState === WebSocket.OPEN) {
        const silence = Buffer.alloc(2400, 0xff); // mu-law 0xFF = zero, 300 ms a 8 kHz
        envoyerMedia(silence, { sousVoix: false });
        finLecture = Math.max(finLecture, Date.now()) + 300;
      }
      if (streamSid) twilio.send(JSON.stringify({ event: "mark", streamSid, mark: { name: `agentdone:${tourDoublure.marque}` } }));
      // L'au revoir dit par la doublure raccroche aussi (terminerReponse, court-circuitee, ne le verrait pas).
      raccrocherSiAuRevoir(texte, { clientAvant: clientApresCloture, attenteClient: tourEnAttente && !tour, coupee: reponseCoupee === tourDoublure.marque,
        apresOutil: reponseApresOutil, outils: false, question: false });
      if (tourEnAttente && !tour) { validerTour(); demanderReponse(); }
    }
  }
  // REDITE (voir `entreeNouvelle`). Une reponse dont le tour n'a apporte AUCUN message nouveau ne peut etre que
  // la precedente redite : son son n'est pas joue et la reponse est annulee. Tant que le doute subsiste, le son
  // attend, et cette attente ne concerne QUE les tours sans entree connue (un « mmm », un souffle, un bruit de
  // ligne) : un tour normal, dont la transcription est arrivee, n'est pas retarde d'une milliseconde.
  function trancherRedite() {
    if (rediteTranchee) return true;
    if (entreeNouvelle || !REDITE_ATTENTE_MS) { rediteTranchee = true; return true; }
    // La transcription arrive ~400 ms apres le commit et le premier son a 0,6-1,4 s : elle est donc presque
    // toujours deja la. On laisse quand meme REDITE_ATTENTE_MS de battement avant de conclure, pour ne pas
    // jeter une vraie reponse le jour ou la transcription tarde ou manque.
    if (!retenueDepuis) retenueDepuis = Date.now();
    if (Date.now() - retenueDepuis < REDITE_ATTENTE_MS) return false; // le son attend
    rediteTranchee = true;
    retenueRedite = [];
    reponseCoupee = respSeq; // la suite du son est jetee, comme pour une reponse coupee
    fluxPrimaire?.couper(); voixGrokGardee = [];
    const debut = agentBuf.trim();
    agentBuf = "";
    try { arreterReponseModele(); } catch {}
    console.log(`[redite] reponse n°${respSeq} jetee : le tour ne portait aucun mot, elle disait « ${debut.slice(0, 70)}… » ${t()} sid=${callSid}`);
    return false;
  }
  // Son de l'agent vers Twilio, et mesure de la latence au premier son de chaque reponse.
  function envoyerSonAgent(ulaw) {
    // Rien ne part tant qu'on ne sait pas si cette reponse est une redite (voir trancherRedite).
    if (!rediteTranchee) {
      retenueRedite.push(ulaw);
      if (!trancherRedite()) return;
      const gardes = retenueRedite;
      retenueRedite = [];
      for (const u of gardes) envoyerSonAgent(u);
      return;
    }
    attenteDepuis = 0;
    // La primaire a parle la premiere : la doublure n'a plus lieu d'etre, et son son ne doit surtout pas
    // s'ajouter derriere. (Quand c'est ELLE qui parle, doublureGagnante est deja vrai.)
    if (!doublureGagnante && doublure?.occupee) doublure.abandonner("la primaire a parle");
    envoyerMedia(ulaw);
    finLecture = Math.max(finLecture, Date.now()) + (ulaw.length / 8000) * 1000;
    audioReponseOctets += ulaw.length;
    if (!premierSon) {
      // LATENCE MESUREE : ce que l'appelant attend vraiment, depuis la fin de sa phrase.
      premierSon = true;
      if (accueilProtegeJusqua === Infinity) accueilProtegeJusqua = Date.now() + (respSeq === 1 ? ACCUEIL_PROTEGE_MS : 0);
      console.log(`[latence] n°${respSeq} premier son ${Date.now() - debutReponseMs} ms apres la creation${finParoleClientMs ? `, ${Date.now() - finParoleClientMs} ms apres la fin de parole du client` : ""}${respSeq === reponseAnticipee ? ` (anticipee${anticipeePreteA ? `, prete ${anticipeePreteA - debutReponseMs} ms apres la creation` : ""})` : ""}${mmmAvantReponse ? " (apres « Mmm »)" : ""} ${t()} sid=${callSid}`);
      finParoleClientMs = 0;
      mmmAvantReponse = false;
    }
  }
  // GROK AVALE LA FIN DES QUESTIONS (17/09/2026, mesure) : une reponse qui se termine sur une question finit
  // abruptement, les dernieres syllabes manquent DANS SON AUDIO (« Allora, que désirez-vous commander ? » : 5 fins
  // coupees sur 5, sur les 9 voix feminines ; une affirmation : 0 sur 5). La meme question suivie de « Je vous
  // écoute ! » : 0 sur 5. La consigne de session ne suffit pas (le modele l'oublie deux fois sur cinq) ; rappelee
  // juste avant chaque reponse, les questions ont fini proprement 4 fois sur 4.
  // ⚠ RETIRE le 17/09 a 08:36 : en appel reel, ce message systeme avant chaque reponse a fait repeter l'accueil
  // puis repondre « Je vous écoute. » a tout. Le banc a quatre tours ne l'avait pas montre. Garde a zero.
  function rappelerFinDeQuestion() {
    if (process.env.RAPPEL_FIN_QUESTION !== "1") return;
    if (!TOURS_PAR_LE_PONT || !(grok && grok.readyState === WebSocket.OPEN)) return;
    grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text: "Rappel pour ta prochaine réponse : si elle contient une question, ne termine pas sur la question. Ajoute après elle deux ou trois mots comme « Je vous écoute. » ou « Dites-moi. »" }] } }));
  }
  // La prise de parole devient un message du client dans la conversation de Grok.
  function validerTour() {
    tourEnAttente = false;
    messageTransmisSansReponse = false; // le client a repondu apres le message transmis : raccrocher redevient possible
    auRevoirComplet = false; endCallRefuse = false; // le client a parle : l'au revoir d'avant ne vaut plus
    if (closingSaid) clientApresCloture = true;
    parasitesDeSuite = 0; // un nouveau tour du client redonne ses deux nouveaux essais (voir lib/parasite.js)
    // La parole du client clot ce que l'agent venait de dire (une anticipation annulee revalide sans rien effacer).
    if (repliqueEnCours) { repliqueAvantClient = repliqueEnCours; repliqueEnCours = ""; }
    if (!(grok && grok.readyState === WebSocket.OPEN)) return;
    grok.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    if (attendreLeTexte()) commitsSansAccuse++;
    if (tour) voixDuTour = tour.voixMs;
    // Un envoi du tampon = un tour du client, sauf la revalidation qui suit une anticipation annulee : c'est la
    // suite de la MEME phrase, ses morceaux doivent finir sur la meme ligne (voir texteDuTour).
    if (memeTourApresAnnulation) memeTourApresAnnulation = false; else tourNo++;
    toursACommettre.push(tourNo);
    tourClient = { idx: null, n: tourNo };
    if (recapTs) clientApresRecap = true;
    relancesOutils = 0;
    relanceSuiteFaite = false;
    checkedIn = false;
    toursValides++;
  }
  function finDuTour() {
    const fini = tour;
    tour = null;
    if (fini) voixDuTour = fini.voixMs; // voir texteFinalRecu (reponse sur le texte)
    if (anticipation && anticipation.tour === fini && !anticipation.annulee) { confirmerAnticipation(fini); return; }
    // L'agent parle encore bien apres ce son : « mmm », « oui », un souffle. Sans coupure possible (demi-duplex),
    // tout ce qui est dit par-dessus l'agent est ignore, comme quand l'audio ne partait pas a Grok.
    const agentContinue = !fini.coupe && finLecture > fini.derniereVoix + 500;
    const pendantAccueil = fini.derniereVoix < accueilProtegeJusqua; // l'annonce de l'IA ne se coupe pas
    const voixMinimale = pendantAccueil ? PAROLE_ACCUEIL_MS : PAROLE_COUPURE_MS;
    // sansMot : l'anticipation de ce tour a montre que Grok n'y reconnaissait aucun mot, et rien n'a suivi.
    if (sansMot(fini) || fini.voixMs < plancherVoix(fini) || (agentContinue && (fini.voixMs < voixMinimale || !bargeIn))) {
      toursIgnores++;
      console.log(`[tour] son ignore : ${Math.round(fini.voixMs)} ms de voix${sansMot(fini) ? " sans mot reconnu" : ""}${agentContinue ? " pendant que l'agent parle" : ""} ${t()}`);
      if (tourEnAttente) {
        // Une vraie prise de parole attend d'etre validee et son audio est dans le meme tampon : on garde le
        // tout (le son bref ne gene pas la transcription) plutot que d'effacer la question avec.
        if (!(generation || outilsEnCours)) { validerTour(); demanderReponse(); }
        return;
      }
      if (generation) retenue = []; // rien d'autre n'est retenu que ce son
      else if (grok && grok.readyState === WebSocket.OPEN) {
        grok.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
        for (const id of itemsAvantEnvoi) texteDeItem.delete(id); // son efface : son texte provisoire aussi
      }
      userBuf = "";
      return;
    }
    finParoleClientMs = fini.derniereVoix;
    attenteDepuis = fini.derniereVoix;
    const occupe = generation || outilsEnCours;
    console.log(`[tour] client : ${Math.round(fini.voixMs)} ms de voix, dernier son a t+${((fini.derniereVoix - debutAppelMs) / 1000).toFixed(2)}${occupe ? ", valide apres la reponse en cours" : ""} ${t()}`);
    if (occupe) { tourEnAttente = true; return; }
    validerTour();
    demanderReponse();
  }

  // Anti-doublons : la transcription Grok est cumulative et peut etre flushee plusieurs fois
  // par tour (pauses + barge-in). Si la nouvelle ligne prolonge la precedente du meme locuteur, on remplace.
  function pushLine(who, raw) {
    const t = (raw || "").trim();
    if (!t) return;
    const last = dialog[dialog.length - 1];
    if (last && last.who === who) {
      const a = normLine(last.msg), b = normLine(t);
      if (a && b && (b.startsWith(a) || a.startsWith(b))) { last.msg = t.length >= last.msg.length ? t : last.msg; return; }
    }
    dialog.push({ who, msg: t });
  }
  // Ligne client du tour en cours. La transcription arrive souvent APRES response.created : on reserve
  // alors la place de la ligne pour qu'elle reste avant la reponse de l'agent, et on la remplit ensuite.
  let tourClient = null; // { idx } depuis le dernier speech_started
  function pushUser() {
    if (!tourClient || tourClient.idx != null) { if (userBuf.trim()) pushLine("Client", userBuf); userBuf = ""; return; }
    tourClient.idx = dialog.length;
    if (tourClient.n != null) ligneDuTour.set(tourClient.n, tourClient.idx);
    dialog.push({ who: "Client", msg: userBuf.trim() });
    userBuf = "";
  }
  // Une transcription du client : y a-t-il de quoi repondre, c'est-a-dire un message que l'agent n'a pas
  // deja utilise ? Un message vide (bruit sans mot) ne compte pas, un message deja servi non plus.
  function noterEntreeClient(itemId, texte) {
    if (itemId) dernierItemClient = itemId;
    if (String(texte || "").trim() && dernierItemClient && dernierItemClient !== itemClientConsomme) entreeNouvelle = true;
  }
  function consommerEntreeClient() {
    itemClientConsomme = dernierItemClient;
    entreeNouvelle = false;
  }
  // PHRASE DU CLIENT EN MORCEAUX (01/10/2026, banc de Dany). Chez xAI, la suite d'une phrase coupee par une
  // anticipation annulee s'ajoute au MEME message, dont la transcription est cumulative (depuis le 09/10/2026 : un
  // NOUVEAU message, dont la transcription reprend depuis le debut, voir texteDuTour). Chez OpenAI, chaque commit
  // du tampon cree son PROPRE message : « Oui, bonjour. » | « J'ai une pompe de relevage… » | « Il me faudrait un
  // devis… ». Le modele les voit tous, mais la ligne du dialogue ne gardait que le dernier morceau, et c'est elle
  // qui part dans le mail de recap (« Client : arobase gmail.com » pour un email entierement epele). On rattache
  // chaque message du client au tour qui l'a envoye (validerTour : un envoi du tampon = un tour, la suite d'une
  // phrase apres une anticipation annulee restant dans le meme), et la ligne du tour est la suite de ses morceaux.
  // ⚠ La ligne s'ecrit DIRECTEMENT a sa place reservee : un « Voilà. » dit juste apres un email epele ouvre un
  // nouveau tour avant que la transcription de l'email arrive, et elle ne doit ni se perdre ni tomber sur la ligne
  // suivante (relecture du 01/10/2026).
  let tourNo = 0;                       // avance a chaque nouveau tour du client
  let memeTourApresAnnulation = false;  // la prochaine validation prolonge le tour en cours
  const toursACommettre = [];           // tours envoyes, dans l'ordre, en attente de leur input_audio_buffer.committed
  const tourDeItem = new Map();         // item_id du client -> tour
  const texteDeItem = new Map();        // item_id du client -> transcription
  const itemsAvantEnvoi = new Set();    // messages du client ouverts par Grok, tampon pas encore envoye : tour inconnu
  let dernierItemAvantEnvoi = null;
  const ligneDuTour = new Map();        // tour -> index de sa ligne dans le dialogue
  function rattacherItem(itemId, n) { if (itemId && !tourDeItem.has(itemId)) tourDeItem.set(itemId, n); }
  function texteDuTour(itemId, texte, cumule) {
    rattacherItem(itemId, tourClient?.n ?? tourNo);
    const n = tourDeItem.get(itemId);
    texteDeItem.set(itemId, cumule ? (texteDeItem.get(itemId) || "") + texte : texte);
    // Les morceaux du tour, plus ceux d'un tour precedent reste sans ligne (sinon ils seraient perdus).
    const morceaux = [...texteDeItem]
      .filter(([id]) => { const m = tourDeItem.get(id); return m === n || (m < n && !ligneDuTour.has(m)); })
      .map(([, s]) => s.trim()).filter(Boolean);
    // Apres une anticipation annulee, Grok ouvre un NOUVEAU message dont la transcription reprend la phrase depuis
    // le debut (09/10/2026) : un morceau que le suivant contient deja ne se repete pas (« Une étaline de chez KSB.
    // Une étaline de chez KSB, référence zéro quarante »).
    // Mots entiers, accents neutralises (« Etaline » / « étaline »), et Grok seul : OpenAI ne change pas.
    const nu = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const contenu = (m, suite) => nu(suite) === nu(m) || nu(suite).startsWith(nu(m) + " ");
    const gardes = MOTEUR_COMPAT ? morceaux : morceaux.filter((m, i) => !morceaux.slice(i + 1).some((suite) => contenu(m, suite)));
    return { n, phrase: gardes.join(" ") };
  }
  function noterTranscription(itemId, texte, cumule) {
    if (typeof texte !== "string") return;
    if (!itemId) { setUser(texte, cumule); return; }
    // Tour pas encore connu : le texte attend l'envoi du tampon (voir itemsAvantEnvoi).
    if (itemsAvantEnvoi.has(itemId)) { texteDeItem.set(itemId, cumule ? (texteDeItem.get(itemId) || "") + texte : texte); return; }
    const { n, phrase } = texteDuTour(itemId, texte, cumule);
    const i = ligneDuTour.get(n);
    if (i != null && dialog[i]?.who === "Client") { dialog[i].msg = phrase; return; }
    if (n === (tourClient?.n ?? tourNo)) { setUser(phrase, false); return; }
    console.log(`[transcription] tour n°${n} sans ligne, gardee pour la ligne suivante « ${phrase.slice(0, 80)} » ${t()} sid=${callSid}`);
  }
  function setUser(texte, cumule) {
    if (typeof texte !== "string") return;
    if (tourClient && tourClient.idx != null && dialog[tourClient.idx]) {
      const l = dialog[tourClient.idx];
      l.msg = (cumule ? l.msg + texte : texte).replace(/^\s+/, "");
    } else userBuf = cumule ? userBuf + texte : texte;
  }
  function pushAgent() { pushLine("Agent", agentBuf); agentBuf = ""; }

  // ---- Cerveau Eleven : transcription cumulative (voir lib/eleven-realtime.js) ----
  const partNouvelleEleven = creerPartNouvelle();

  // ---- Cerveau OpenAI (voir CERVEAU) ----
  // `voix` : OpenAI parle lui-meme (secours quand ElevenLabs tombe), en mu-law 8 kHz pour Twilio.
  // ⚠ Les outils de DaleVoz arrivent SANS `type` : Grok les acceptait, OpenAI refuse alors TOUTE la session
  // (« Missing required parameter: 'session.tools[0].type' », bascule du 01/10 02:52 UTC) et l'agent repond sans
  // consigne, en anglais, avec le decoupage des tours d'OpenAI. On remet chaque outil a la forme exacte attendue.
  function outilsPourOpenAI(outils) {
    return (outils || []).filter((o) => o?.name).map((o) => ({
      type: "function",
      name: o.name,
      ...(o.description ? { description: o.description } : {}),
      parameters: o.parameters && typeof o.parameters === "object" ? o.parameters : { type: "object", properties: {} },
    }));
  }
  function configSessionOpenAI(instructions, outils, voix) {
    const normes = outilsPourOpenAI(outils);
    return {
      type: "realtime",
      ...(instructions ? { instructions } : {}),
      ...(normes.length ? { tools: normes, tool_choice: "auto" } : {}),
      output_modalities: voix ? ["audio"] : ["text"],
      audio: {
        input: { format: { type: "audio/pcmu" }, transcription: { model: transcriptionAppel, language: AGENT_LANG, ...(consigneTranscription(transcriptionAppel, AGENT_LANG) ? { prompt: consigneTranscription(transcriptionAppel, AGENT_LANG) } : {}) }, turn_detection: null },
        ...(voix ? { output: { format: { type: "audio/pcmu" }, voice: voixOpenaiAppel } } : {}),
      },
    };
  }
  let sessionOpenAI = null, sessionOpenAIReessayee = false;
  let rejouerSession = null; // pose par openGrok : relit la config Dale Voz et rejoue session.update (parcours)
  let voixDeSecoursActive = false;
  function voixDeSecours() {
    if (!CERVEAU_OPENAI || voixDeSecoursActive || !(grok && grok.readyState === WebSocket.OPEN)) return;
    voixDeSecoursActive = true;
    grok.send(JSON.stringify({ type: "session.update", session: { type: "realtime", output_modalities: ["audio"], audio: { output: { format: { type: "audio/pcmu" }, voice: voixOpenaiAppel } } } }));
    console.log(`[cerveau] OpenAI parle avec sa voix (${voixOpenaiAppel}) jusqu'a la fin de l'appel ${t()} sid=${callSid}`);
  }

  // ---- Accueil ----
  // L'accueil de la porte Telephone (Format et Accueil de Dale Voz) se dit MOT POUR MOT au premier tour.
  // PRE-ENREGISTRE quand la voix est ElevenLabs (30/09/2026) : le faire ecrire par Grok coutait la mise en route
  // de sa session (~1,5 s, 20 000 caracteres de consigne) plus 1 a 5 s de Grok, soit 6,7 s de silence au
  // decroche sur l'appel de Coq du 30/09. La phrase est fixe : sa voix sort du cache (lib/lecture-eleven.js)
  // des que DaleVoz a repondu, pendant que Grok se prepare, puis Grok apprend qu'il l'a dite.
  let accueilEtat = "aucun";   // aucun | attente | joue | echec
  let accueilTexte = "", accueilInjecte = false;
  // ACCUEIL_TEXTE : l'accueil d'un pont sans Dale Voz (bancs, configuration locale).
  function texteAccueil() {
    // Reprise apres un transfert sans reponse : la premiere phrase est fixe, donc pre-enregistrable comme l'accueil.
    if (reprise) return phraseReprise({ nom: reprise.reglage?.nom, langue: reprise.langue });
    const brut = typeof sessionDV?.greeting === "string" ? sessionDV.greeting : (sessionDV ? "" : process.env.ACCUEIL_TEXTE || "");
    return brut.trim() ? saluerSelonHeure(brut.trim()) : "";
  }
  function demanderAccueilAGrok() {
    const accueil = texteAccueil();
    if (TOURS_PAR_LE_PONT) marquerGeneration();
    const consigne = `Dis exactement cette phrase, mot pour mot, sans rien ajouter avant ni apres, ${ACCUEIL_JEU}, puis ecoute : « ${collerPonctuation(accueil)} »`;
    // ⚠ Chez OpenAI, `instructions` d'une reponse REMPLACE celles de la session : avec la seule consigne, le modele
    // repondait a la consigne (« D'accord, je vais le dire exactement comme vous l'avez demandé. », banc de Dany du
    // 01/10/2026). On lui redonne donc sa consigne entiere, suivie de la phrase a dire.
    const instructions = MOTEUR_COMPAT && sessionOpenAI?.instructions
      ? `${sessionOpenAI.instructions}\n\n# Ta toute premiere replique\n${consigne}`
      : consigne;
    if (CERVEAU_ELEVEN) {
      // Eleven Realtime ne cree AUCUNE reponse sur un response.create sans message du client, et ignore `response.instructions`
      // (banc du 20/10 : « reponse jamais terminee », l'accueil n'est jamais venu). La consigne entre donc comme un message.
      grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: `(SYSTEME : l'appel vient de commencer, le client n'a encore rien dit. ${consigne})` }] } }));
      entreeNouvelle = true;
      grok.send(JSON.stringify({ type: "response.create" }));
      return;
    }
    grok.send(JSON.stringify(accueil
      // Laisse au modele, il perdait contre un prompt qui imposait sa propre premiere phrase.
      ? { type: "response.create", response: { instructions } }
      : { type: "response.create" }));
  }
  function lancerAccueilEnregistre() {
    if (!(lectureActive() || lectureAccueil) || !streamSid) return;
    accueilTexte = texteAccueil();
    if (!accueilTexte) return;
    accueilEtat = "attente";
    const t0 = Date.now();
    (lecture || lectureAccueil).accueil(accueilTexte).then(({ ulaw, cache }) => {
      if (finalized || accueilEtat !== "attente") return;
      accueilEtat = "joue";
      console.log(`[accueil] pre-enregistre (${cache ? "cache" : `synthetise en ${Date.now() - t0} ms`}), ${(ulaw.length / 8000).toFixed(1)} s ${t()} sid=${callSid}`);
      jouerAccueil(ulaw);
    }).catch((err) => {
      if (accueilEtat !== "attente") return;
      accueilEtat = "echec";
      console.log(`[accueil] ElevenLabs en echec (${err.message}) : Grok dira l'accueil ${t()} sid=${callSid}`);
      // Cerveau OpenAI : il n'ecrit qu'en texte tant que la lecture est active, et personne ne dirait l'accueil.
      // La lecture est donc coupee pour l'appel et OpenAI parle de sa voix (session ouverte en audio, ou basculee).
      if (CERVEAU_OPENAI) { lectureEnEchec = true; voixDeSecours(); }
      if (grokReady) demanderAccueilAGrok();
    });
  }
  // L'accueil compte comme la reponse n°1 : memes compteurs, meme queue de silence, meme mark de fin de lecture.
  function jouerAccueil(ulaw) {
    respSeq++;
    debutReponseMs = Date.now(); premierSon = false; audioReponseOctets = 0;
    rediteTranchee = true; retenueRedite = [];
    agentSpeaking = true; agentSpeakingSince = Date.now();
    for (let o = 0; o < ulaw.length; o += 8000) envoyerSonAgent(ulaw.subarray(o, o + 8000));
    envoyerMedia(Buffer.alloc(2400, 0xff), { sousVoix: false }); // 300 ms de silence, comme terminerReponse
    finLecture = Math.max(finLecture, Date.now()) + 300;
    if (streamSid) twilio.send(JSON.stringify({ event: "mark", streamSid, mark: { name: `agentdone:${respSeq}` } }));
    agentBuf = accueilTexte; pushAgent();
    repliqueEnCours = accueilTexte;
    if (grokReady) injecterAccueil();
  }
  // Une phrase fixe jouee par le pont (annonce du transfert), comptee comme une reponse : memes compteurs, meme queue
  // de silence, meme mark de fin de lecture que l'accueil. Le texte entre dans le dialogue ; le modele l'apprend a part.
  function jouerPhraseFixe(ulaw, texte) {
    respSeq++;
    debutReponseMs = Date.now(); premierSon = false; audioReponseOctets = 0;
    rediteTranchee = true; retenueRedite = [];
    agentSpeaking = true; agentSpeakingSince = Date.now();
    for (let o = 0; o < ulaw.length; o += 8000) envoyerSonAgent(ulaw.subarray(o, o + 8000));
    envoyerMedia(Buffer.alloc(2400, 0xff), { sousVoix: false }); // 300 ms de silence, comme terminerReponse
    finLecture = Math.max(finLecture, Date.now()) + 300;
    if (streamSid) twilio.send(JSON.stringify({ event: "mark", streamSid, mark: { name: `agentdone:${respSeq}` } }));
    agentBuf = texte; pushAgent();
    repliqueEnCours = texte;
  }
  function injecterAccueil() {
    if (accueilInjecte || !(grok && grok.readyState === WebSocket.OPEN)) return;
    accueilInjecte = true;
    grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: accueilTexte }] } }));
  }

  async function openGrok() {
    // L'agent joué vient de Dale Voz quand le numéro appelé y est rattaché ;
    // sinon le pont garde sa configuration locale (prompt en fichier), ce qui
    // fait tourner Motralec et Palazzo tant que leur numéro n'est pas branché.
    if (dalevozActif && toNumber) {
      canalDV = (await resoudreNumero(toNumber, { reprise: true })).canal ?? null; // appel deja admis par /twiml : jamais refuse ici
      if (canalDV) {
        // Le fil Dale Voz de l'appel, ouvert des le decroche (07/11/2026) : sans lui, aucun parcours n'est servi.
        // En reprise apres transfert, c'est le fil de la premiere partie. Plateforme ancienne ou lente : null, comme avant.
        if (!sessionIdDV) {
          sessionIdDV = reprise?.sessionId || (await ouvrirAppel({
            tenantId: canalDV.tenantId,
            agentSlug: canalDV.agentSlug,
            appelId: callSid,
            userId: frPhone(fromNumber) || undefined,
            locale: canalDV.locale,
          }));
          console.log(`[dalevoz] fil de l'appel ${sessionIdDV ? (reprise ? "repris " : "ouvert ") + sessionIdDV : "NON ouvert (pas de parcours)"} ${t()} sid=${callSid}`);
        }
        sessionDV = await chargerSession({
          tenantId: canalDV.tenantId,
          agentSlug: canalDV.agentSlug,
          locale: canalDV.locale,
          sessionId: sessionIdDV || undefined,
        });
        if (!sessionDV) console.error(`[dalevoz] config introuvable pour ${canalDV.agentSlug}, repli sur la config locale`);
        else {
          if (typeof sessionDV.telephone?.couperLaParole === "boolean") bargeIn = sessionDV.telephone.couperLaParole;
          console.log(`[dalevoz] agent ${canalDV.agentSlug} (${sessionDV.tools?.length ?? 0} outils, coupure ${bargeIn ? "oui" : "non"}) pour ${toNumber} ${t()}`);
        }
        // Ce que la tablette du restaurant a regle (pause, ruptures...) doit etre dans le contexte
        // de CET appel, qui part juste apres. Plafonne : un Dale Voz lent ne retarde pas le decroche.
        if (profilPizzeria()) {
          const t0 = Date.now();
          await Promise.race([pizzeria.rafraichir({ tenantId: canalDV.tenantId, agentSlug: canalDV.agentSlug }, { forcer: true }), new Promise((r) => setTimeout(r, 1500))]);
          console.log(`[restaurant] etat relu en ${Date.now() - t0} ms`);
        }
      }
    }
    // Le moteur et la voix choisis pour l'agent (07/11/2026) : AVANT l'accueil enregistre et le jeton.
    appliquerMoteurDeLAgent();
    // Le transfert vient de l'agent Dale Voz ; les variables du pont ne valent que pour un pont sans Dale Voz
    // (un reglage de canal appartient a l'agent, jamais au service qui decroche pour tous les clients).
    reglageT = reglageTransfert(sessionDV?.telephone, sessionDV ? {} : { numero: TRANSFERT_NUMERO, nom: TRANSFERT_NOM });
    identifiantsT = canalDV
      ? (canalDV.accountSid && canalDV.authToken ? { accountSid: canalDV.accountSid, authToken: canalDV.authToken } : null)
      : TWILIO_LOCAL;
    if (reglageT) console.log(`[transfert] possible vers ${reglageT.nom || "l'equipe"} (${reglageT.source}, sonnerie ${reglageT.sonnerie} s, confirmation ${reglageT.confirmation ? "oui" : "non"}, sinon ${reglageT.siPasDeReponse})${identifiantsT ? "" : " MAIS sans identifiants Twilio : outil retire"}${reprise ? ", mais coupe pendant cette reprise" : ""} sid=${callSid}`);
    // L'annonce du transfert, enregistree pendant le decroche (cache du processus : un seul appel a ElevenLabs par phrase).
    if (reglageT && identifiantsT && !reprise && lectureActive()) {
      const texte = phraseAnnonceAppelant({ nom: reglageT.nom, langue: sessionDV?.locale || canalDV?.locale || AGENT_LANG });
      lecture.accueil(texte).then(({ ulaw }) => { annonceTransfert = { texte, ulaw }; }).catch(() => {});
    }
    lancerAccueilEnregistre(); // sans attendre Grok
    let token;
    if (CERVEAU_ELEVEN) { // jeton ephemere contre la cle ElevenLabs ; la consigne et les outils suivent par session.update
      try {
        token = await jetonEleven({ cle: process.env.ELEVENLABS_API_KEY, base: ELEVEN_REALTIME_URL, session: sessionEleven({ jeton: true }) });
      } catch (e) {
        // Avant le 07/11/2026 : `return`, et l'appel restait MUET. Desormais Grok prend l'appel.
        console.error(`[eleven] ${e.message} : repli sur Grok pour cet appel sid=${callSid}`);
        basculerSurGrok();
      }
    }
    if (!CERVEAU_ELEVEN && !CERVEAU_OPENAI) { // OpenAI s'ouvre cote serveur avec la cle, sans jeton ephemere
      try {
        const tok = await fetch(`${XAI_REALTIME_BASE}/v1/realtime/client_secrets`, {
          method: "POST",
          headers: { Authorization: `Bearer ${XAI_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ expires_after: { seconds: 600 } }),
        }).then((r) => r.json());
        token = tok.value || tok.secret || tok.token || (tok.client_secret && tok.client_secret.value);
      } catch (e) {
        console.error("[grok] token error", e);
        return;
      }
      if (!token) { console.error("[grok] pas de token"); return; }
    }

    // Le modele, la vitesse et le seuil VAD viennent de l'onglet Voix de l'agent Dale Voz quand il y en a un.
    const modele = CERVEAU_ELEVEN ? modeleElevenAppel : CERVEAU_OPENAI ? modeleOpenaiAppel : GROK_MODEL_IMPOSE || sessionDV?.oral?.famille === "grok" && /^grok-voice/.test(sessionDV.oral.modele || "") && sessionDV.oral.modele || sessionDV?.model || GROK_MODEL;
    modeleAppel = modele;
    const vitesse = Number(sessionDV?.speed) || GROK_SPEED;
    const seuilVad = Number(sessionDV?.threshold) || GROK_VAD_THRESHOLD;
    if (Number(sessionDV?.silenceMs) > 0) finDeTourMs = Math.min(1500, Math.max(500, Number(sessionDV.silenceMs)));
    // Fond sonore : la fiche de l'agent dans Dale Voz prime sur la variable du service, ce qui permet a
    // chaque client de choisir le sien (un preset, ou son propre WAV depose). Tant que la plateforme
    // n'envoie pas le champ, on retombe sur AMBIANCE, donc rien ne casse cote Dany ni cote Palazzo.
    ambiance = await resoudreAmbiance(
      sessionDV?.ambiance ?? AMBIANCE,
      Number(sessionDV?.ambianceGain) > 0 ? Number(sessionDV.ambianceGain) : AMBIANCE_GAIN,
      AMBIANCE_RATIO_VOIX
    );
    if (ambiance) console.log(`[ambiance] « ${ambiance.libelle} », boucle de ${ambiance.secondes.toFixed(0)} s, gain ${AMBIANCE_GAIN} ${t()} sid=${callSid}`);
    // La connexion a ElevenLabs s'ouvre pendant que Grok se prepare : l'accueil n'attend pas la poignee de main,
    // et une cle morte ou une voix retiree fait partir l'appel sur la voix de Grok avant le premier mot.
    if (lecture) lecture.chauffer().then((ok) => {
      if (ok === true) return;
      lectureEnEchec = true;
      voixDeSecours(); // session OpenAI deja ouverte en texte : elle passe a la voix (sinon elle s'ouvre directement en voix)
      console.log(`[lecture] ElevenLabs injoignable a l'ouverture (${ok}) : voix de ${CERVEAU_OPENAI ? "secours d'OpenAI" : "Grok"} pour cet appel ${t()} sid=${callSid}`);
    });
    if (TOURS_PAR_LE_PONT && MMM_APRES_MS > 0) sonDAttente(sessionDV?.voice || GROK_VOICE, vitesse).then((s) => { sonMmm = s; });
    grok = CERVEAU_ELEVEN
      ? new WebSocket(urlRealtimeEleven(modele, ELEVEN_REALTIME_URL), { headers: { Authorization: `Bearer ${token}` } })
      : CERVEAU_OPENAI
      ? new WebSocket(`wss://api.openai.com/v1/realtime?model=${modele}`, { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` } })
      : new WebSocket(`${XAI_REALTIME_BASE.replace(/^http/, "ws")}/v1/realtime?model=${modele}`, [`xai-client-secret.${token}`]);

    // Consigne et outils de l'appel, composes depuis `sessionDV` : a l'ouverture, puis de nouveau quand un outil de
    // Dale Voz rend `reconfigurer: true` (parcours, casquette, 07/11/2026). Meme composition dans les deux cas.
    const composerSession = () => {
      const callerFr = frPhone(fromNumber);
      const callerSpoken = callerFr ? frPhoneSpoken(callerFr) : "";
      const instructionsBase = sessionDV?.instructions || RECEPTION_PROMPT;
      // LA CARTE DANS LA SESSION (16/09/2026). Branche sur Dale Voz, l'agent cherchait chaque question sur les
      // pizzas dans la base de connaissance : « Je vais vérifier ça pour vous », un outil, puis une seconde
      // reponse, soit deux a trois secondes de plus au telephone (et une fois 11 s de silence). La carte qui
      // chiffre les commandes est deja dans le pont : on la donne, sauf si le prompt la contient deja.
      // Commandes par Dale Voz : la carte et l'etat du restaurant sont deja dans les instructions publiees.
      const profilLocal = profilPizzeria();
      const carte = profilLocal ? pizzeria.carteTexte() : "";
      const premiereLigneCarte = carte.split("\n").find((l) => l.startsWith("- ")) || "";
      const carteAjoutee = carte && !(premiereLigneCarte && instructionsBase.includes(premiereLigneCarte))
        ? `La carte complète et à jour, avec les prix, est ci-dessous. Pour une question sur les pizzas, les formules, les desserts, les boissons, leurs ingrédients ou leurs prix, réponds directement à partir d'elle, sans outil de recherche et sans annoncer que tu vérifies.\n\n${carte}`
        : "";
      const contexte = [
        profilLocal ? pizzeria.contexteAppel() : "",
        callerFr ? `Le client appelle depuis le numéro ${callerFr}. Quand tu lui relis ce numéro à voix, tu prononces EXACTEMENT ceci, mot pour mot, sans le recalculer ni changer un seul groupe : « ${callerSpoken} ». C'est son numéro de rappel par défaut, tu le connais déjà.` : "",
        carteAjoutee,
        "Au téléphone, un silence de ta part laisse le client dans le vide. Ne termine jamais une réponse sur une simple confirmation (« Oui, vingt-deux heures est possible. ») : enchaîne dans la même réponse sur l'étape suivante, par une question. Seul l'au revoir final ne pose pas de question.",
        EVITER_FIN_SUR_QUESTION ? "Au téléphone, ta voix avale la fin d'une réponse qui se termine sur une question. Ne finis donc jamais sur le point d'interrogation : après ta question, ajoute toujours deux ou trois mots, variés d'une fois sur l'autre (« Je vous écoute. », « Dites-moi. », « Prenez votre temps. »)." : "",
        TYPO_COLLEE ? CONSIGNE_PONCTUATION : "",
        reprise ? consigneReprise(reprise) : "",
      ].filter(Boolean).join("\n");
      const sessionInstructions = collerPonctuation(contexte ? `${instructionsBase}\n\n# Contexte de cet appel\n${contexte}` : instructionsBase);
      // Le transfert n'est offert que si l'appel peut vraiment basculer : un numero lisible et les
      // identifiants Twilio du numero appele. Il remplace alors request_handoff de Dale Voz, qui ne
      // fait qu'ouvrir une demande dans la messagerie : au telephone, le client attendrait pour rien.
      // Dale Voz fournit l'outil, avec la consigne « quand transferer » de l'agent ; sinon l'outil local.
      // En reprise (personne n'a pris), plus de transfert : on ne refait pas sonner dans le vide.
      const transfertPossible = Boolean(reglageT && identifiantsT && !reprise);
      const outilsDV = (sessionDV?.tools ?? []).filter((t) =>
        t.name === "transferer_appel" ? transfertPossible : !(transfertPossible && t.name === "request_handoff"));
      const outilTransfertDV = outilsDV.some((t) => t.name === "transferer_appel");
      const outils = [
        ...(profilLocal ? pizzeria.tools : []),
        ...(transfertPossible && !outilTransfertDV ? [outilTransfert(reglageT.nom)] : []),
        ...outilsDV,
      ];
      // LA REFLEXION VIENT DE L'AGENT (16/09/2026). `grok-voice-latest` est un alias de think-fast-2.0,
      // qui reflechit avant de parler, et la doc xAI met `reasoning.effort` a "high" par defaut. Le pont
      // envoyait toujours GROK_REASONING (defaut "high") : un agent regle sur « Rapide » dans l'onglet
      // Voix (Palazzo) reflechissait quand meme avant chaque reponse, d'ou la latence remontee par Jacky.
      const effort = sessionDV?.reasoning === "none" || sessionDV?.reasoning === "high" ? sessionDV.reasoning : GROK_REASONING;
      return { sessionInstructions, outils, effort, carteAjoutee };
    };
    // `rejeu` : le nouveau catalogue REMPLACE l'ancien, meme vide. Sans `tools: []`, une session.update sans outils
    // garderait ceux de l'etape precedente, donc le droit d'agir hors de l'etape. A l'ouverture, rien ne change.
    const envoyerSession = ({ sessionInstructions, outils, effort }, rejeu = false) => {
      const remplacer = (s) => (rejeu && !s.tools ? { ...s, tools: [] } : s);
      if (CERVEAU_ELEVEN) {
        // Le modele parle lui-meme (mu-law 8 kHz). Consigne et outils par session.update, accepte des l'ouverture.
        sessionOpenAI = { instructions: sessionInstructions, outils };
        grok.send(JSON.stringify({ type: "session.update", session: remplacer(sessionEleven({ instructions: sessionInstructions, tools: outilsPourOpenAI(outils) })) }));
        return;
      }
      if (CERVEAU_OPENAI) {
        // Sortie TEXTE seule (ElevenLabs lit) ; l'audio du client arrive en mu-law tel que Twilio le donne.
        // ElevenLabs deja injoignable a l'ouverture : OpenAI parle lui-meme, avec sa voix (voir voixDeSecours).
        sessionOpenAI = { instructions: sessionInstructions, outils };
        grok.send(JSON.stringify({ type: "session.update", session: remplacer(configSessionOpenAI(sessionInstructions, outils, !lectureActive())) }));
        return;
      }
      grok.send(JSON.stringify({
        type: "session.update",
        session: remplacer({
          instructions: sessionInstructions,
          ...(outils.length ? { tools: outils, tool_choice: "auto" } : {}),
          voice: sessionDV?.voice || GROK_VOICE,
          reasoning: { effort },
          ...(TOURS_PAR_LE_PONT ? {} : { turn_detection: { type: "server_vad", threshold: seuilVad, prefix_padding_ms: 300, silence_duration_ms: 600 } }),
          input_audio_transcription: { language: AGENT_LANG }, // ancien schema, ignore en silence par xAI : garde pour compatibilite
          audio: {
            input: {
              format: { type: "audio/pcm", rate: GROK_RATE },
              transcription: { model: "grok-transcribe", language_hint: AGENT_LANG },
              ...(TOURS_PAR_LE_PONT ? { turn_detection: null } : {}),
            },
            output: { format: { type: "audio/pcm", rate: GROK_RATE }, speed: vitesse },
          },
        }),
      }));
    };
    // LES PARCOURS AU TELEPHONE (07/11/2026). Un outil de parcours de Dale Voz (demarrer_parcours, parcours_renseigner,
    // etape_terminee) rend `reconfigurer: true` : la consigne et le catalogue de l'etape ont change cote plateforme. On
    // relit la config de session (meme conversation) et on rejoue session.update AVANT de rendre le resultat de l'outil,
    // comme le widget (use-grok-voice.ts). Seules la consigne et la liste d'outils changent : voix, modele, vitesse et
    // reglages du telephone restent ceux du decroche, l'appel ne coupe pas. `false` = rien n'a ete applique.
    rejouerSession = async () => {
      if (!canalDV || !(grok && grok.readyState === WebSocket.OPEN)) return false;
      const neuf = await chargerSession({ tenantId: canalDV.tenantId, agentSlug: canalDV.agentSlug, locale: canalDV.locale, sessionId: sessionIdDV });
      if (!neuf || typeof neuf.instructions !== "string" || !(grok && grok.readyState === WebSocket.OPEN)) return false;
      sessionDV = { ...(sessionDV || {}), instructions: neuf.instructions, tools: Array.isArray(neuf.tools) ? neuf.tools : [] };
      const s = composerSession();
      envoyerSession(s, true);
      // La doublure garde la consigne et les outils du decroche : elle repondrait hors de l'etape. On la ferme.
      if (doublure) { doublure.fermer(); doublure = null; console.log(`[doublure] fermee : la session a ete reconfiguree sid=${callSid}`); }
      console.log(`[parcours] session rejouee : ${s.outils.length} outil(s) (${s.outils.map((o) => o.name).join(", ") || "aucun"}), consigne ${s.sessionInstructions.length} car ${t()} sid=${callSid}`);
      return true;
    };

    grok.on("open", () => {
      const { sessionInstructions, outils, effort, carteAjoutee } = composerSession();
      console.log(`[session] cerveau=${CERVEAU_ELEVEN ? "eleven" : CERVEAU_OPENAI ? "openai" : "grok"} modele=${modele} reflexion=${effort} tours=${TOURS_PAR_LE_PONT ? "pont fin_de_tour=" + finDeTourMs + "ms" : "grok seuil=" + seuilVad} vitesse=${vitesse} coupure=${bargeIn ? "oui" : "non"} carte=${carteAjoutee ? "ajoutee" : "non"} anticipation=${ANTICIPATION_MS}ms doublure=${HEDGE_APRES_MS ? HEDGE_APRES_MS + "ms" : "non"} ambiance=${ambiance ? ambiance.libelle : "non"} lecture=${lectureActive() ? "elevenlabs" : CERVEAU_OPENAI ? "openai-" + voixOpenaiAppel : "grok"} fin_de_tour=${eot ? "modele seuil=" + EOT_SEUIL + " delai=" + EOT_DELAI_MS + "ms filet=" + finDeTourMs + "ms" : "silence seul"} ${t()} sid=${callSid}`);
      envoyerSession({ sessionInstructions, outils, effort });
      if (CERVEAU_OPENAI) return;
      // La doublure joue la MEME session, moins ce qui ne la concerne pas : elle n'entend jamais le client,
      // son historique lui arrive en texte. Elle garde les outils pour savoir qu'un tour en demande un : dans
      // ce cas on la jette et on attend la primaire, qui seule sait derouler le cycle.
      if (TOURS_PAR_LE_PONT && HEDGE_APRES_MS > 0) ouvrirDoublure({ modele, vitesse, effort, sessionInstructions, outils });
    });

    grok.on("message", (raw) => {
      let e;
      try { e = JSON.parse(raw.toString()); } catch { return; }
      // JOURNAL_GROK=1 : chaque evenement du modele (hors morceaux d'audio et de texte), pour les bancs.
      if (JOURNAL_GROK && !/delta$|^ping$/.test(e.type)) console.log(`[grok:tout] ${e.type}${e.item_id ? " item=" + e.item_id : ""}${e.item ? " " + e.item.type + "/" + (e.item.role || "") + " id=" + e.item.id + " " + JSON.stringify(e.item.content || "").slice(0, 120) : ""}${e.error ? " " + JSON.stringify(e.error).slice(0, 200) : ""} ${t()}`);
      switch (e.type) {
        case "ping":
          grok.send(JSON.stringify({ type: "pong", ...(e.event_id ? { event_id: e.event_id } : {}) }));
          break;
        case "session.updated":
          if (!grokReady) {
            grokReady = true;
            // Accueil pre-enregistre (voir lancerAccueilEnregistre) : deja joue, Grok apprend seulement qu'il l'a
            // dit ; encore en route, il le saura quand il partira ; sinon, c'est Grok qui le dit.
            if (accueilEtat === "joue") injecterAccueil();
            else if (accueilEtat !== "attente") demanderAccueilAGrok();
          } // salut une fois
          break;
        case "response.created":
          // Eleven : une reponse que le pont n'a pas demandee, creee juste apres une coupure de parole (banc du 21/10 : elle reste
          // ouverte et bloque le tour suivant, ou parle par-dessus le client). On l'arrete et on ignore tout ce qu'elle produit.
          if (CERVEAU_ELEVEN && !attenteCreation && !relanceOutilDemandee && !anticipation && Date.now() - derniereCoupureMs < 5000) {
            reponseSpontanee = true;
            setTimeout(() => { reponseSpontanee = false; }, 4000); // filet : si son response.done ne vient jamais, l'agent ne reste pas muet
            console.log(`[eleven] reponse creee d'elle-meme apres la coupure de parole, arretee et ignoree ${t()} sid=${callSid}`);
            arreterReponseModele();
            break;
          }
          // Grok repond de lui-meme a un tampon envoye : la demande retenue du pont n'a plus d'objet.
          if (abandonnerReponseDifferee()) console.log(`[tour] Grok repond de lui-meme, la demande du pont ne part pas ${t()} sid=${callSid}`);
          if (TOURS_PAR_LE_PONT) { marquerGeneration(); reponseActive = true; }
          attenteCreation = false;
          if (anticipation) anticipation.etat = "creee";
          attenteSuite = null;
          reponseApresOutil = relanceOutilDemandee;
          relanceOutilDemandee = false;
          resteAudio = Buffer.alloc(0);
          audioReponseOctets = 0; debutReponseMs = Date.now(); premierSon = false;
          rediteTranchee = false; retenueRedite = []; retenueDepuis = 0;
          // Nouvelle reponse : la doublure repart de zero, et ce qu'elle produisait encore n'a plus d'objet.
          doublureGagnante = false; resteAudioDoublure = Buffer.alloc(0);
          if (doublure?.occupee) doublure.abandonner("nouvelle reponse de la primaire");
          pushUser(); // le tour du client est fini, l'agent repond
          respSeq++;
          fluxPrimaire?.couper(); fluxDoublure?.couper(); fluxDoublure = null; voixGrokGardee = []; itemsReponse = [];
          fluxPrimaire = lectureActive() ? ouvrirLecturePrimaire(respSeq) : null;
          agentSpeaking = true; agentSpeakingSince = Date.now(); // Dany commence a parler -> on coupe l'ecoute (anti-echo)
          if (reponseAnticipee === -1) reponseAnticipee = respSeq;
          console.log(`[turn] Dany n°${respSeq}${anticipation || reponseAnticipee === respSeq ? " (anticipee)" : ""} ${t()}`);
          break;
        case "response.function_call_arguments.done":
          if (reponseSpontanee) break; // reponse creee d'elle-meme apres une coupure : ses outils (end_call !) ne s'executent pas
          if (respSeq === primaireJetee) break; // reponse doublee : ses outils ne s'executent pas, elle sera effacee
          pendingCalls.push({ name: e.name, callId: e.call_id, args: e.arguments });
          break;
        case "response.output_audio.delta": {
          if (!e.delta || !streamSid || twilio.readyState !== WebSocket.OPEN) break;
          if (reponseSpontanee) break;
          // Reponse coupee par le client : xAI ne sait pas annuler une reponse (response.cancel est
          // « Unsupported » dans sa doc), donc la suite qu'il genere encore est jetee ici.
          if (respSeq === reponseCoupee) break;
          if (respSeq === primaireJetee) break; // la doublure joue ce tour a sa place
          if (DOUBLURE_TEST_MS && doublure && Date.now() - debutReponseMs < DOUBLURE_TEST_MS) break; // banc
          // Voix de secours d'OpenAI : deja en mu-law 8 kHz (audio/pcmu), rien a convertir.
          if (MOTEUR_COMPAT) { livrerSonPrimaire(Buffer.from(e.delta, "base64")); break; }
          const brut = Buffer.concat([resteAudio, Buffer.from(e.delta, "base64")]);
          const pair = brut.length - (brut.length % 2);
          resteAudio = Buffer.from(brut.subarray(pair)); // 0 ou 1 octet
          if (pair === 0) break;
          const pcm = Buffer.from(brut.subarray(0, pair)); // copie : offset pair, sinon Int16Array leve
          const ulaw = pcm16ToUlaw8k(pcm, GROK_RATE);
          if (ulaw.length === 0) { mediasVides++; break; }
          // Lecture ElevenLabs : la voix de Grok ne part pas, elle attend de cote au cas ou ElevenLabs lacherait.
          if (lectureActive()) { voixGrokGardee.push(ulaw); break; }
          livrerSonPrimaire(ulaw);
          break;
        }
        case "response.output_text.delta": // OpenAI en sortie texte seule (voir CERVEAU)
        case "response.output_audio_transcript.delta":
          if (reponseSpontanee) break;
          if (respSeq === primaireJetee) break; // reponse doublee : son texte n'est pas dit
          if (e.delta) { agentBuf += sansBalises(e.delta); if (CLOSING_RE.test(agentBuf)) noterCloture(); }
          if (e.delta && lectureActive() && fluxPrimaire?.marque === respSeq && respSeq !== reponseCoupee && respSeq !== primaireJetee
            && !(DOUBLURE_TEST_MS && doublure && Date.now() - debutReponseMs < DOUBLURE_TEST_MS)) { // banc : la primaire muette
            // La primaire a du texte : c'est elle qui parlera, la doublure n'a plus d'objet (en mode Grok, c'est
            // son premier son qui la congedie, dans envoyerSonAgent).
            if (!doublureGagnante && doublure?.occupee && !fluxPrimaire.texteRecu) doublure.abandonner("la primaire a du texte");
            envoyerTexteLecture(e.delta);
          }
          break;
        case "response.done": {
          cumulerUsage(e.response?.usage); // toutes les reponses facturees, y compris spontanees, annulees ou doublees
          if (reponseSpontanee) { reponseSpontanee = false; break; } // fin de la reponse ignoree ci-dessus
          if (primaireASolder && respSeq === primaireASolder) { solderPrimaire(e); break; }
          libererTamponLecture(); // un début retenu qui n'était pas un mot parasite part à la lecture avant sa fin
          // Lecture ElevenLabs : Grok a fini d'ECRIRE, mais la synthese de la fin de son texte est peut-etre encore en
          // route. Tout ce qui clot la reponse (queue de silence, mark de fin de lecture, outils, relance, au
          // revoir) attend qu'elle soit livree, sinon il partirait AVANT la voix.
          const f = fluxPrimaire;
          if (f && f.marque === respSeq && !f.fini) {
            f.fin();
            if (!f.fini) {
              f.quandFini(() => {
                if (respSeq !== f.marque) { console.log(`[lecture] fin de la reponse n°${f.marque} ignoree : la n°${respSeq} a commence ${t()} sid=${callSid}`); return; }
                finReponseGrok(e);
              });
              break;
            }
          }
          finReponseGrok(e);
          break;
        }
        case "conversation.item.input_audio_transcription.updated":
        case "conversation.item.input_audio_transcription.completed":
          if (e.type.endsWith(".completed")) cumulerUsageTranscription(e.usage);
          // Eleven ne consomme pas son tampon d'entree : la transcription reprend TOUT l'appel. On ne garde que le neuf.
          if (CERVEAU_ELEVEN && typeof e.transcript === "string") e = { ...e, transcript: partNouvelleEleven(e.transcript, e.item_id) };
          if (process.env.JOURNAL_DIALOGUE === "1") console.log(`[transcription] ${e.type.split(".").pop()} item=${e.item_id} ligne=${tourClient ? tourClient.idx : "aucune"} « ${e.transcript} » ${t()}`);
          noterEntreeClient(e.item_id, e.transcript);
          noterTranscription(e.item_id, e.transcript, false); // cumulatif ou final : remplace le morceau
          if (e.type.endsWith(".completed") && surTexte()) textesClient.set(e.item_id, e.transcript || "");
          // Transcription finale d'un tampon envoye (celles d'avant l'envoi sont provisoires) : la reponse peut partir.
          if (e.type.endsWith(".completed") && finalesAttendues.has(e.item_id) && e.transcript !== derniereFinale.get(e.item_id)) {
            derniereFinale.set(e.item_id, e.transcript);
            const reste = finalesAttendues.get(e.item_id) - 1;
            if (reste > 0) finalesAttendues.set(e.item_id, reste); else finalesAttendues.delete(e.item_id);
            if (!texteClientEnAttente()) texteFinalRecu(e.transcript);
          }
          break;
        case "conversation.item.input_audio_transcription.failed":
          // Reponse sur le texte : une transcription en echec ne viendra plus, la reponse part tout de suite sur le
          // son au lieu d'attendre le plafond.
          console.log(`[texte] transcription en echec item=${e.item_id} ${String(e.error?.message || "").slice(0, 120)} ${t()} sid=${callSid}`);
          if (surTexte() && finalesAttendues.has(e.item_id)) {
            finalesAttendues.delete(e.item_id);
            if (!texteClientEnAttente() && reponseDifferee) envoyerReponseDifferee("sur le son, transcription en echec");
          }
          break;
        case "conversation.item.input_audio_transcription.delta":
          noterEntreeClient(e.item_id, e.delta);
          noterTranscription(e.item_id, e.delta, true);
          break;
        case "conversation.item.added":
          if (e.item?.id) itemsAjoutes.add(e.item.id);
          if (e.item?.role === "user" && e.item.type === "message" && (e.item.content || []).some((c) => /audio/.test(c?.type || ""))) {
            // Grok ouvre le message du client des qu'il entend parler, AVANT que le pont envoie le tampon : rattache
            // ici, la phrase prenait le numero du tour PRECEDENT, et la console decalait les lignes du client d'un tour
            // (09/10/2026). Le tour se fixe alors a l'envoi (input_audio_buffer.committed).
            if (TOURS_PAR_LE_PONT && !MOTEUR_COMPAT && !tourDeItem.has(e.item.id)) { itemsAvantEnvoi.add(e.item.id); dernierItemAvantEnvoi = e.item.id; }
            else rattacherItem(e.item.id, tourClient?.n ?? tourNo);
          }
          if (reponseActive && e.item?.id && e.item.role !== "user") itemsReponse.push(e.item.id);
          if (process.env.JOURNAL_ELEMENTS === "1") console.log(`[element] ajoute ${e.item?.id} ${e.item?.role || e.item?.type} apres ${e.previous_item_id ?? "-"} (reponse n°${respSeq}${reponseActive ? " active" : ""}) ${t()}`);
          // Ce que la reponse anticipee ajoute (message, appels d'outil) s'effacera avec elle si elle est annulee.
          if (anticipation && anticipation.etat !== "demandee" && e.item?.id && e.item.role !== "user") anticipation.items.push(e.item.id);
          if (!typesVus.has(e.type)) { typesVus.add(e.type); console.log(`[grok] ${e.type}${e.item?.type ? " " + e.item.type : ""} ${t()}`); }
          break;
        case "conversation.item.deleted":
          suppressionsEnCours = Math.max(0, suppressionsEnCours - 1);
          essaisSuppression.delete(e.item_id);
          console.log(`[grok] ${e.type}${e.item_id ? " " + e.item_id : ""} ${t()}`);
          break;
        case "input_audio_buffer.committed":
          // Le message cree par un envoi du tampon appartient au tour qui l'a envoye (voir texteDuTour).
          if (toursACommettre.length) rattacherItem(e.item_id, toursACommettre.shift());
          if (attendreLeTexte() && commitsSansAccuse > 0 && e.item_id) {
            commitsSansAccuse--;
            finalesAttendues.set(e.item_id, (finalesAttendues.get(e.item_id) || 0) + 1);
          }
          if (surTexte() && e.item_id && !sonsClient.includes(e.item_id)) sonsClient.push(e.item_id);
          // Message ouvert par Grok avant l'envoi (voir itemsAvantEnvoi) : son tour est connu, son texte prend sa ligne.
          if (itemsAvantEnvoi.delete(e.item_id) && texteDeItem.has(e.item_id)) noterTranscription(e.item_id, texteDeItem.get(e.item_id), false);
          if (!typesVus.has(e.type)) { typesVus.add(e.type); console.log(`[grok] ${e.type} ${t()}`); }
          break;
        case "input_audio_buffer.speech_started": {
          if (TOURS_PAR_LE_PONT) break; // en mode manuel, Grok signale encore la parole : le pont a deja decide
          tourNo++;
          tourClient = { idx: null, n: tourNo };
          if (recapTs) clientApresRecap = true;
          lastCallerMs = Date.now();
          relancesOutils = 0;
          checkedIn = false; // le client reparle : on reinitialise la detection de silence
          finParoleClientMs = 0;
          // COUPURE SUR VRAIE PRISE DE PAROLE (16/09/2026). Jacky : « des fins de phrase coupees ». Chaque debut
          // de parole detecte videait tout de suite la file Twilio : un « mmm », un souffle ou un « oui »
          // d'acquiescement coupait la fin de la phrase de l'agent. La decision se prend dans verifierCoupure,
          // sur la voix mesuree par le pont. Jamais pendant l'accueil : il annonce l'IA.
          parleSelonGrok = true;
          entenduSurAgent = false; coupeCeTour = false; voixMaxTour = 0;
          console.log(`[turn] client ${t()} voix_pont=${Math.round(voixRecenteMs)}ms${e.audio_start_ms != null ? ` debut_audio=${e.audio_start_ms} pos=${Math.round(audioEnvoyeMs)}` : ""}`);
          verifierCoupure();
          break;
        }
        case "input_audio_buffer.speech_stopped":
          if (TOURS_PAR_LE_PONT) break;
          finParoleClientMs = Date.now();
          parleSelonGrok = false;
          console.log(`[turn] client se tait ${t()}${e.audio_end_ms != null ? ` fin_audio=${e.audio_end_ms} pos=${Math.round(audioEnvoyeMs)}` : ""}`);
          if (entenduSurAgent && !coupeCeTour) console.log(`[turn] son bref ignore (${Math.round(voixMaxTour)} ms de voix), l'agent finit sa phrase sid=${callSid}`);
          break;
        case "error": {
          // Effacement refuse trop tot (voir supprimerElement) : nouvel essai, sans rien relacher d'autre.
          const introuvable = /Item not found: ([0-9a-f-]{36})/i.exec(e.error?.message || "");
          if (introuvable && essaisSuppression.has(introuvable[1])) {
            const id = introuvable[1];
            suppressionsEnCours = Math.max(0, suppressionsEnCours - 1);
            if (essaisSuppression.get(id) < 4) setTimeout(() => supprimerElement(id), 300);
            else { essaisSuppression.delete(id); console.log(`[grok] effacement abandonne apres 4 essais : ${id} ${t()} sid=${callSid}`); }
            break;
          }
          // OpenAI signale une annulation sans reponse active (anticipation deja soldee), xAI l'ignorait : rien a faire.
          if (e.error?.code === "response_cancel_not_active") break;
          // Reponse sur le texte : un tampon vide refuse n'aura jamais de transcription, il ne doit pas faire attendre
          // la reponse jusqu'au plafond.
          if (surTexte() && e.error?.code === "input_audio_buffer_commit_empty") {
            commitsSansAccuse = Math.max(0, commitsSansAccuse - 1);
            console.log(`[texte] tampon vide refuse, aucune transcription a attendre ${t()} sid=${callSid}`);
            if (!texteClientEnAttente()) texteFinalRecu("");
            break;
          }
          // Configuration de session refusee par OpenAI : sans elle, l'agent parle sans consigne et OpenAI decoupe
          // les tours lui-meme. On la renvoie une fois SANS les outils, la consigne et le decoupage par le pont
          // valant mieux que rien, et on le crie dans le journal.
          if (MOTEUR_COMPAT && !grokReady && /^session/.test(e.error?.param || "") && sessionOpenAI && !sessionOpenAIReessayee) {
            sessionOpenAIReessayee = true;
            console.error(`[cerveau] session refusee par OpenAI (${e.error?.message}) : renvoyee SANS outils ${t()} sid=${callSid}`);
            grok.send(JSON.stringify({ type: "session.update", session: CERVEAU_ELEVEN ? sessionEleven({ instructions: sessionOpenAI.instructions }) : configSessionOpenAI(sessionOpenAI.instructions, [], !lectureActive()) }));
            break;
          }
          // Ignorees en silence jusqu'au 16/09/2026 : une erreur de Grok ne laissait aucune trace.
          console.error(`[grok] erreur ${JSON.stringify(e.error || e).slice(0, 300)} ${t()} sid=${callSid}`);
          // Un effacement refuse (anticipation annulee) n'est pas un refus de reponse : rien a relacher.
          if (suppressionsEnCours > 0 && /item/i.test(JSON.stringify(e.error || e))) { suppressionsEnCours--; break; }
          // Une demande de reponse refusee ne doit pas laisser la voix du client retenue pour toujours.
          // Une demande encore retenue (voir ATTENTE_TEXTE_MS) ne part plus : elle partirait apres coup, peut-etre
          // pendant que le client parle, sans chien de garde.
          // Pendant la retenue, seule une erreur sur le tampon ou la reponse vaut refus : une autre laisserait venir la
          // reponse automatique de Grok sur une voix relachee, creee et jamais terminee (agent muet).
          if (reponseDifferee && !/buffer|audio|response|commit/i.test(JSON.stringify(e.error || e))) break;
          if (TOURS_PAR_LE_PONT && generation && !reponseActive && !anticipation) { abandonnerReponseDifferee(); abandonnerAttenteTexte(); generation = false; attenteCreation = false; lacherRetenue(); }
          break;
        }
        default:
          // Tout le reste une fois par appel, sauf ce qui peut expliquer une reponse perdue (annulation,
          // remplacement, tampon valide), journalise a chaque fois : l'essai du 16/09 a vu une reponse creee
          // disparaitre sans response.done, et rien ne disait pourquoi.
          if (/cancel|truncat|interrupt|commit|clear|fail|incomplete|delete/i.test(e.type) || !typesVus.has(e.type)) {
            typesVus.add(e.type);
            console.log(`[grok] ${e.type}${e.response?.id ? " " + e.response.id : ""}${e.item?.type ? " " + e.item.type : ""} ${t()}`);
          }
          break;
      }
    });

    grok.on("close", (code, raison) => {
      if (!finalized) console.error(`[grok] ws fermee en cours d'appel code=${code} ${String(raison || "").slice(0, 120)} sid=${callSid}`);
    });
    grok.on("error", (err) => console.error("[grok] ws error", err.message));
  }

  // RTT reel entre le pont et le Media Engine de Twilio, par ping WebSocket natif. C'est la SEULE mesure
  // possible de ce saut : Voice Insights ne donne le poste reseau que pour ConversationRelay, jamais pour Media
  // Streams. Elle dit si le pont est bien place : nos numeros sont traites en `us1` (Virginie), donc un pont
  // europeen fait traverser l'Atlantique a l'audio deux fois de plus par tour. Cinq pings au debut de l'appel,
  // la mediane au journal, rien d'autre : aucune incidence sur la conversation.
  function mesurerRttTwilio() {
    const mesures = [];
    let n = 0;
    const tic = setInterval(() => {
      if (finalized || twilio.readyState !== WebSocket.OPEN || n >= 5) {
        clearInterval(tic);
        if (mesures.length) {
          const tri = mesures.slice().sort((a, b) => a - b);
          console.log(`[reseau] rtt twilio mediane ${tri[tri.length >> 1]} ms (${mesures.map(Math.round).join(", ")}) sid=${callSid}`);
        }
        return;
      }
      n++;
      const t0 = Date.now();
      try { twilio.ping(); } catch { clearInterval(tic); return; }
      twilio.once("pong", () => mesures.push(Date.now() - t0));
    }, 1500);
  }
  twilio.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.event === "start") {
      streamSid = m.start.streamSid;
      callSid = m.start.callSid;
      fromNumber = (m.start.customParameters && (m.start.customParameters.from || m.start.customParameters.From)) || null;
      toNumber = (m.start.customParameters && (m.start.customParameters.to || m.start.customParameters.To)) || null;
      console.log(`[call] start sid=${callSid} from=${fromNumber} to=${toNumber}`);
      if (m.start.customParameters?.reprise === "transfert") {
        reprise = registreTransferts.lire(callSid);
        if (reprise) { reprise.repriseConnectee = true; clearTimeout(reprise.minuteurReprise); }
        console.log(`[transfert] ${reprise ? `l'agent reprend l'appel (${reprise.issue || "?"})` : "reprise demandee mais registre vide"} sid=${callSid}`);
      }
      mesurerRttTwilio();
      openGrok();
    } else if (m.event === "media") {
      // Filet si le mark "agentdone" se perd : jamais tant que l'audio envoye n'a pas fini de jouer (une longue
      // reponse depasse AGENT_SPEAKING_MAX_MS), et le silence repart de la fin de lecture.
      if (agentSpeaking && Date.now() - agentSpeakingSince > AGENT_SPEAKING_MAX_MS && Date.now() > finLecture + 2000) { agentSpeaking = false; lastCallerMs = Math.max(Date.now(), finLecture); }
      // BARGE_IN=1 : la voix du client part TOUJOURS a Grok, meme pendant que l'agent parle,
      // et un debut de parole coupe la reponse en cours. Sans lui (Motralec), le demi-duplex
      // reste : on n'ecoute pas tant que Twilio n'a pas fini de lire, et le client ne peut
      // pas interrompre. Constate le 16/09/2026 sur Palazzo : l'agent lit la carte et
      // relance apres chaque outil, le client reste sourd jusqu'a 25 s et n'arrive pas a
      // l'arreter. L'echo qui avait motive le demi-duplex venait d'un haut-parleur ; un
      // combine n'en produit pas, et une fausse coupure coute moins qu'un agent qu'on ne
      // peut pas faire taire.
      // Une fois l'annonce du transfert partie, plus rien ne va a Grok : le client parle deja a l'humain.
      if (transfert && transfert.etat !== "annonce") return;
      const pcm = ulaw8kToPcm16(Buffer.from(m.media.payload, "base64"), GROK_RATE);
      // Le modele de fin de tour voit TOUT l'appel, sans trou : il juge la prosodie des secondes qui precedent
      // la pause, pas la pause elle-meme. Le decoupage par tour se fait au moment de l'interroger, pas ici.
      eot?.pousser(pcm);
      const rms = rmsPcm16(pcm);
      const niveau = rms < 150 ? 0 : rms < 300 ? 1 : rms < 600 ? 2 : rms < 1200 ? 3 : rms < 2400 ? 4 : 5;
      sonHisto[niveau]++;
      if (Date.now() < finLecture) sonHistoAgent[niveau]++;
      const paquetMs = (pcm.length / 2 / GROK_RATE) * 1000;
      const maintenant = Date.now();
      if (TOURS_PAR_LE_PONT) {
        // Seuil de voix adapte a la ligne : deux fois le plancher de bruit des 5 dernieres secondes, borne entre
        // SEUIL_SON_RMS et 1200 (une voix basse au telephone reste au-dessus).
        niveaux[niveauxIdx] = rms;
        niveauxIdx = (niveauxIdx + 1) % niveaux.length;
        if (niveauxN < niveaux.length) niveauxN++;
        if (maintenant - seuilCalculeA > 500 && niveauxN >= 50) {
          const tri = Array.from(niveaux.subarray(0, niveauxN)).sort((x, y) => x - y);
          seuilVoix = Math.min(1200, Math.max(SEUIL_SON_RMS, tri[Math.floor(niveauxN * 0.1)] * 2));
          if (seuilVoix > seuilMax) seuilMax = seuilVoix;
          seuilCalculeA = maintenant;
        }
      }
      const voix = rms >= (TOURS_PAR_LE_PONT ? seuilVoix : SEUIL_SON_RMS);
      const voixMs = voix ? paquetMs : 0;
      voixRecenteMs += voixMs - voixFenetre[voixFenetreIdx];
      voixFenetre[voixFenetreIdx] = voixMs;
      voixFenetreIdx = (voixFenetreIdx + 1) % voixFenetre.length;
      if (TOURS_PAR_LE_PONT) {
        if (attenteCreation && !reponseDifferee && maintenant - creationDemandeeA > REPONSE_IGNOREE_MS) reponseIgnoree();
        if (attenteDepuis && MMM_APRES_MS > 0 && !tour && !transfert && !endRequested && maintenant - attenteDepuis >= MMM_APRES_MS
          && maintenant >= finLecture && (generation || outilsEnCours || tourEnAttente)
          && !(reponseActive && maintenant - debutReponseMs < MMM_CREEE_DEPUIS_MS) // son imminent : pas de « Mmm » devant
          && !(generation && !reponseActive && maintenant - generationDemandeeA < 400)) jouerMmm(maintenant); // relance tout juste demandee
        // Ambiance de salle (voir AMBIANCE). Le fond est CONTINU : il ne dépend plus d'un blanc qui dure, il
        // comble simplement tout moment où rien d'autre ne part. Le reste du temps il est déjà mélangé dans
        // l'audio de l'agent par envoyerMedia, donc il n'y a ici aucune condition sur l'état du dialogue :
        // la seule question est « la file de Twilio est-elle vide ? », et c'est ce que dit finLecture.
        // Aucune garde n'est nécessaire, ce fond ne retarde rien et la vraie réponse passe devant.
        if (ambiance && maintenant >= finLecture && !endRequested) jouerAmbiance(Math.round(paquetMs * 8));
        // Doublure (voir HEDGE_APRES_MS) : une reponse CREEE, muette depuis plus de HEDGE_APRES_MS, est un vrai
        // blocage de Grok (une reponse normale parle 0,6 a 1,4 s apres sa creation). On demande la meme reponse
        // a la seconde session et on jouera celle qui parle. Jamais pendant un cycle d'outils : la doublure ne
        // sait pas les executer, et la relance qui suit un outil est simplement lente, pas bloquee.
        if (doublure && !doublureGagnante && reponseActive && !outilsEnCours && !tour && !transfert && !endRequested
          && !premierSon && audioReponseOctets === 0 && doublureTour !== respSeq
          && !(lectureActive() && fluxPrimaire?.marque === respSeq && fluxPrimaire.texteRecu) // lue par ElevenLabs : muette = sans texte
          && maintenant - debutReponseMs >= HEDGE_APRES_MS) demanderDoublure(maintenant);
        // Filet : si la doublure ne rend jamais son `response.done` (ws morte), la generation resterait ouverte
        // et le pont sourd. Au-dela de TOUR_MAX_MS on rend la main a la primaire, quoi qu'il arrive.
        if (doublureGagnante && maintenant - debutReponseMs > TOUR_MAX_MS) {
          console.log(`[doublure] silencieuse depuis ${maintenant - debutReponseMs} ms : on rend la main ${t()} sid=${callSid}`);
          doublureGagnante = false; generation = false; lacherRetenue();
        }
        // Seules les prises de parole partent a Grok (300 ms avant, 600 ms de silence apres) : son tampon ne
        // contient que ce que le client a dit, et un son ignore s'efface sans rien laisser.
        if (voix) {
          if (!tour) {
            tour = { debut: maintenant, voixMs: 0, derniereVoix: maintenant, coupe: false };
            lastCallerMs = maintenant;
            attenteSuite = null;
            // Le client reprend la parole : ce que la doublure produisait repondait a l'etat d'avant.
            if (!doublureGagnante && doublure?.occupee) doublure.abandonner("le client reprend la parole");
            // Les transcriptions en direct de cette prise de parole ne doivent pas reecrire la ligne du tour precedent.
            if (tourClient && tourClient.idx != null) tourClient = null;
            envoyerAGrok(preroll.splice(0));
          }
          tour.voixMs += paquetMs;
          tour.derniereVoix = maintenant;
          if (anticipation && anticipation.tour === tour && !anticipation.annulee && (anticipation.voixDepuis += paquetMs) >= ANNULATION_VOIX_MS) {
            annulerAnticipation(`le client reprend (${Math.round(anticipation.voixDepuis)} ms de voix)`);
          }
        }
        if (tour) {
          envoyerAGrok([pcm]);
          verifierCoupure();
          if (tour && !voix && peutAnticiper(maintenant)) lancerAnticipation();
          // Fin de tour par modele (voir EOT_MODELE). Il REMPLACE le comptage de silence, qui ne reste qu'en
          // filet : des EOT_DELAI_MS de silence on interroge le modele, et sa reponse ne vaut que si le client
          // n'a pas reparle depuis l'instant ou on la lui a demandee (il n'a vu que l'audio d'alors).
          if (eot && tour && !voix && maintenant - tour.derniereVoix >= EOT_DELAI_MS) eot.demander(maintenant);
          if (eot && tour) {
            const v = eot.prendreVerdict();
            if (v && v.p >= EOT_SEUIL && v.demandeA > tour.derniereVoix) {
              eotFini++;
              const silence = Math.round(maintenant - tour.derniereVoix);
              console.log(`[eot] fini a ${(v.p).toFixed(3)} apres ${Math.round(v.demandeA - tour.derniereVoix)} ms de silence, verdict rendu en ${Math.round(v.ms)} ms, ${Math.round(finDeTourMs - silence)} ms avant le filet ${t()} sid=${callSid}`);
              finDuTour();
            }
          }
          if (tour && ((!voix && maintenant - tour.derniereVoix >= finDeTourMs) || maintenant - tour.debut > TOUR_MAX_MS)) finDuTour();
        } else {
          preroll.push(pcm);
          if (preroll.length > PREROLL_PAQUETS) preroll.shift();
          if (attenteSuite && !generation && !outilsEnCours && !tourEnAttente && !endRequested && !transfert
            && maintenant > Math.max(finLecture, lastCallerMs) + RELANCE_SUITE_MS) {
            attenteSuite = null;
            relanceSuiteFaite = true;
            console.log(`[tour] le client attend la suite, l'agent enchaine ${t()}`);
            promptGrok("(SYSTÈME : ta dernière phrase ne posait pas de question et le client attend. Enchaîne tout de suite sur l'étape suivante, en une phrase courte qui pose une question, suivie de deux ou trois mots comme « Je vous écoute. ».)");
          }
        }
      } else {
        verifierCoupure();
        if (grok && grok.readyState === WebSocket.OPEN && grokReady && (bargeIn || !agentSpeaking)) {
          grok.send(JSON.stringify({ type: "input_audio_buffer.append", audio: pcm.toString("base64") }));
          audioEnvoyeMs += paquetMs;
        }
      }
    } else if (m.event === "mark") {
      if (m.mark && m.mark.name === "hangup" && endRequested) { try { twilio.close(); } catch {} }
      else if (m.mark && m.mark.name === "transfert") lancerTransfert("fin de l'annonce");
      else if (m.mark && /^agentdone(:|$)/.test(m.mark.name) && (m.mark.name === "agentdone" || Number(m.mark.name.split(":")[1]) === respSeq)) { agentSpeaking = false; lastCallerMs = Date.now(); console.log(`[turn] lecture finie ${m.mark.name} ${t()} sid=${callSid}`); } // Dany a fini de parler (audio joue) : on rouvre l'ecoute + on relance le compte a rebours du silence. Le mark d'une reponse anterieure (outil suivi d'une relance) est ignore.
    } else if (m.event === "stop") {
      finalize();
    }
  });
  twilio.on("close", (code, raison) => {
    console.log(`[twilio] flux ferme code=${code} ${String(raison || "").slice(0, 120)} medias_vides_evites=${mediasVides} sid=${callSid}`);
    finalize();
  });
  twilio.on("error", (err) => { console.error("[twilio] ws error", err.message); finalize(); });

  // Filet anti-credits : si le client se tait apres la cloture (8s) ou reste inactif longtemps (30s),
  // on raccroche, au cas ou l'agent n'aurait pas appele end_call.
  // Fait parler Dany via une instruction systeme injectee (check-in ou conge).
  function promptGrok(text) {
    try {
      grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: collerPonctuation(text) }] } }));
      entreeNouvelle = true; // la consigne EST l'entree a laquelle repondre
      if (TOURS_PAR_LE_PONT) marquerGeneration();
      grok.send(JSON.stringify({ type: "response.create" }));
    } catch {}
  }

  // Outils : un appel d'outil termine la reponse du modele. On renvoie le resultat PUIS on relance,
  // sinon il reste muet. Plafond de relances par tour client, sinon il s'enchaine tout seul.
  const outilLocal = (nom) => profilPizzeria() && pizzeria.tools.some((t) => t.name === nom);

  // Pendant les outils, une prise de parole qui se termine attend la relance au lieu de demander sa propre
  // reponse : deux response.create se croiseraient.
  async function runTools(calls) {
    outilsEnCours = true;
    try { return await executerOutils(calls); } finally { outilsEnCours = false; }
  }
  async function executerOutils(calls) {
    if (!(grok && grok.readyState === WebSocket.OPEN)) return;
    const audioDeLaReponse = audioReponseOctets; // ce que la reponse qui appelle ces outils a deja dit
    let raccroche = false;
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.args || "{}"); } catch {}
      // Commande modifiee : un nouveau recapitulatif est exige, quel que soit l'executant de l'outil.
      if (c.name === "chiffrer_commande") { recapTs = 0; clientApresRecap = false; }
      let out;
      if (c.name === "end_call" && messageTransmisSansReponse) {
        // GARDE (17/09/2026, repetition de demo) : « Lorenzo vous rappellera… », end_call dans la meme reponse, et le
        // client raccroche au nez sans avoir pu donner son prenom. Apres un message transmis, on ne raccroche pas tant
        // que le client n'a pas repondu. Refuse une fois : si l'agent insiste, le second essai passe.
        messageTransmisSansReponse = false;
        out = { ok: false, erreur: "raccrochage refusé", consigne: "Ne raccroche pas maintenant : tu viens de transmettre un message et le client n'a pas encore répondu. Demande-lui en une phrase courte s'il y a autre chose pour lui, puis attends sa réponse." };
        console.log(`[garde] raccrochage refuse juste apres un message transmis ${t()} sid=${callSid}`);
      } else if (c.name === "end_call" && CERVEAU_ELEVEN && audioDeLaReponse === 0 && !auRevoirComplet && !endCallRefuse) {
        // GARDE (21/10/2026, appel de Coq chez Chiara) : Eleven appelle end_call dans une reponse SANS voix, apres une coupure de
        // parole qui avait avale l'au revoir : le pont raccrochait au nez du client, qui parlait encore. Refuse une fois : l'agent
        // dit d'abord au revoir, puis rappelle end_call (le second essai passe, ou l'au revoir entier a deja ete entendu).
        endCallRefuse = true;
        out = { ok: false, erreur: "raccrochage refusé", consigne: "Ne raccroche pas maintenant : le client n'a pas entendu ton au revoir en entier. Dis-lui au revoir en une phrase courte, puis appelle end_call." };
        console.log(`[garde] end_call sans voix ni au revoir entendu : refuse, l'agent dira au revoir d'abord ${t()} sid=${callSid}`);
      } else if (c.name === "end_call") {
        // Outil de Dale Voz : cote web la surface raccroche, ici c'est Twilio.
        out = { ok: true };
        raccroche = true;
        setTimeout(() => requestHangup("end_call"), 1500);
      } else if (c.name === "transferer_appel") {
        const qui = reglageT?.nom || "quelqu'un de l'équipe";
        if (!(reglageT && identifiantsT && callSid) || reprise) {
          out = { ok: false, erreur: "transfert indisponible", consigne: "Le transfert n'est pas possible pour le moment : dis-le simplement et propose de transmettre un message pour que l'équipe rappelle." };
        } else if (transfert) {
          out = { ok: true, deja_en_cours: true, consigne: "Le transfert est déjà en cours : ne dis plus rien." };
        } else {
          transfert = { etat: "annonce", motif: String(args.motif || "").slice(0, 200), filet: null, annonceFaite: false };
          if (audioDeLaReponse > 0) {
            // L'agent a deja prevenu dans la reponse qui demande le transfert : on basculera a la fin de ce qu'il dit.
            transfert.annonceFaite = true;
            out = { ok: true, consigne: "Le transfert est lancé et tu as prévenu le client. Ne dis plus rien." };
          } else if (annonceTransfert && lectureActive()) {
            // L'agent n'a rien dit : le pont joue l'annonce enregistree tout de suite, sans second aller-retour au modele.
            jouerPhraseFixe(annonceTransfert.ulaw, annonceTransfert.texte);
            annonceAInjecter = annonceTransfert.texte;
            transfert.annonceFaite = true;
            out = { ok: true, consigne: "Le transfert est lancé et le client a été prévenu. Ne dis plus rien." };
          } else {
            // Filet : si la phrase d'annonce ne vient jamais (relance plafonnee, reponse perdue), on bascule quand meme.
            transfert.filet = setTimeout(() => lancerTransfert("filet"), 12000);
            out = { ok: true, consigne: `Le transfert vers ${qui} est lancé. Si tu n'as pas déjà prévenu le client, dis seulement : « Je vous passe ${qui}, ne quittez pas. » Sinon, ne dis rien. Ensuite, plus un mot.` };
          }
        }
      } else if (outilLocal(c.name)) {
        try {
          out = await pizzeria.runAsync(c.name, args, {
            callSid,
            from: frPhone(fromNumber),
            recapConfirme: recapTs > 0 && clientApresRecap,
            dv: canalDV ? { tenantId: canalDV.tenantId, agentSlug: canalDV.agentSlug } : null,
          });
        }
        catch (err) { out = { ok: false, erreur: err.message }; console.error(`[outil] ${c.name} KO`, err); }
      } else if (canalDV) {
        const commande = OUTILS_DE_COMMANDE.has(c.name);
        // Le rendez-vous (02/10/2026) a besoin de l'appel lui aussi : le numero a confirmer, et le CallSid qui relie
        // le rendez-vous a la conversation ecrite au raccrochage.
        const rdv = OUTILS_RDV.has(c.name);
        if (commande && c.name === "enregistrer_commande") console.log(`[outil] enregistrer_commande : replique envoyee ${repliqueAvantClient ? `(${repliqueAvantClient.length} car) « …${repliqueAvantClient.slice(-160)} »` : "aucune"} ${t()}`);
        const reponse = await executerOutil({
          tenantId: canalDV.tenantId,
          agentSlug: canalDV.agentSlug,
          outil: c.name,
          args,
          sessionId: sessionIdDV,
          locale: canalDV.locale,
          ...(commande ? { appel: { id: callSid, telephone: frPhone(fromNumber), recapConfirme: recapTs > 0 && clientApresRecap, ...(repliqueAvantClient ? { replique: repliqueAvantClient.slice(-2000) } : {}) } } : {}),
          ...(rdv ? { appel: { id: callSid, telephone: frPhone(fromNumber) } } : {}),
        });
        // La plateforme renvoie { output } deja serialise ; null = elle n'a pas repondu.
        out = reponse?.output ?? { ok: false, erreur: "outil indisponible" };
        // PARCOURS (07/11/2026) : `reconfigurer: true` = l'etape a change cote plateforme. Consigne et outils sont rejoues
        // AVANT de rendre le resultat, sinon le modele parlerait de la nouvelle etape avec l'ancien catalogue. Echec :
        // le resultat devient une erreur, comme sur le widget, plutot qu'une etape appliquee a moitie.
        if (demandeReconfiguration(out)) {
          let applique = false;
          try { applique = rejouerSession ? await rejouerSession() : false; }
          catch (err) { console.error(`[parcours] rejeu de la session KO : ${err.message} sid=${callSid}`); }
          if (!applique) {
            console.log(`[parcours] ${c.name} demande une reconfiguration NON appliquee ${t()} sid=${callSid}`);
            out = { error: "La suite de cette démarche n'a pas pu être chargée au téléphone. Ne la poursuis pas : propose au client de transmettre sa demande à l'équipe." };
          }
        }
        if (c.name === "enregistrer_commande" && typeof out === "string" && /"ok":\s*true/.test(out)) commandeEnregistreeDV = true;
        if (c.name === "demander_rappel" && typeof out === "string") {
          try {
            const o = JSON.parse(out);
            if (o && o.ok && typeof o.alerte === "string" && o.alerte.trim()) rappelRdv = o.alerte.trim().slice(0, 600);
          } catch {}
        }
      } else {
        out = { ok: false, erreur: `outil inconnu ${c.name}` };
      }
      if (c.name === "transmettre_message") messageTransmisSansReponse = true;
      const sortie = typeof out === "string" ? out : JSON.stringify(out);
      console.log(`[outil] ${c.name} ${JSON.stringify(args)} -> ${sortie.slice(0, 300)} ${t()}`);
      dialog.push({ who: "Outil", msg: `${c.name} ${JSON.stringify(args)} -> ${sortie}` });
      if (!(grok && grok.readyState === WebSocket.OPEN)) return;
      // Le recapitulatif et les consignes rendus par les outils sont repris tels quels par le modele : meme typographie.
      grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: c.callId, output: collerPonctuation(sortie) } }));
      entreeNouvelle = true; // le resultat de l'outil EST l'entree a laquelle la relance repond
    }
    // TRANSFERT DEJA ANNONCE (par l'agent ou par le pont) : pas de relance, on bascule a la fin de ce qui est en file.
    // L'annonce jouee par le pont entre dans la conversation du modele APRES les resultats d'outils, pour garder
    // l'ordre appel d'outil, resultat, phrase.
    if (transfert && transfert.etat === "annonce" && transfert.annonceFaite) {
      if (annonceAInjecter && grok && grok.readyState === WebSocket.OPEN) {
        grok.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: annonceAInjecter }] } }));
      }
      annonceAInjecter = "";
      console.log(`[transfert] annonce faite, pas de relance : bascule a la fin de la lecture ${t()} sid=${callSid}`);
      preparerTransfert();
      return;
    }
    // Ce que le client a dit pendant la reponse ou les outils entre dans la conversation avant la relance.
    const tourPendant = TOURS_PAR_LE_PONT && tourEnAttente && !tour;
    // L'au revoir est deja dit dans la reponse qui raccroche : la relancer faisait partir un second « À tout à
    // l'heure ! » pendant le raccrochage (repetition de demo du 17/09). Sans au revoir dit, la relance le fait dire.
    const auRevoirDit = raccroche && audioDeLaReponse > 0 && calls.every((c) => c.name === "end_call");
    // Grok repond de lui-meme a tout tampon envoye (voir ATTENTE_TEXTE_MS) : sans relance, on n'envoie rien.
    if (tourPendant && !(auRevoirDit && !MOTEUR_COMPAT)) validerTour();
    if (auRevoirDit) {
      console.log(`[outil] end_call : pas de relance, l'au revoir est deja dit ${t()} sid=${callSid}`);
      return;
    }
    if (relancesOutils < MAX_RELANCES_OUTILS || tourPendant) {
      relancesOutils++;
      relanceOutilDemandee = true;
      if (TOURS_PAR_LE_PONT) marquerGeneration();
      rappelerFinDeQuestion();
      creerReponse(); // un tour dit pendant les outils attend son texte, comme les autres
    } else {
      console.log(`[outil] plafond de relances atteint sid=${callSid}`);
      if (transfert && transfert.etat === "annonce") preparerTransfert(); // pas de phrase d'annonce a attendre
    }
  }

  // L'annonce est generee : on pose un mark derriere l'audio en file chez Twilio, qui le renvoie
  // quand tout a ete joue. Le filet repart de la fin de lecture estimee, pour le cas ou le mark se perd.
  function preparerTransfert() {
    if (!transfert || transfert.etat !== "annonce") return;
    transfert.etat = "attente";
    clearTimeout(transfert.filet);
    if (streamSid) { try { twilio.send(JSON.stringify({ event: "mark", streamSid, mark: { name: "transfert" } })); } catch {} }
    transfert.filet = setTimeout(() => lancerTransfert("filet apres annonce"), Math.max(0, finLecture - Date.now()) + 4000);
  }

  // Bascule l'appel chez Twilio. Reussi, Twilio ferme le flux : finalize() ecrit l'appel dans Dale Voz
  // avec le motif de fin. Rate, l'agent reprend la parole et propose un message a transmettre.
  async function lancerTransfert(pourquoi) {
    if (!transfert || transfert.etat === "lance" || finalized) return;
    if (!(reglageT && identifiantsT)) { transfert = null; return; }
    transfert.etat = "lance";
    clearTimeout(transfert.filet);
    const qui = reglageT.nom || "l'équipe";
    // Le registre AVANT l'appel REST : Twilio peut rappeler le message chuchote, et fermer le flux, avant
    // meme d'avoir repondu a la requete. `ecrit` se resout quand finalize() a ecrit la premiere partie.
    const entree = registreTransferts.poser(callSid, {
      reglage: reglageT,
      accountSid: identifiantsT.accountSid,
      authToken: identifiantsT.authToken,
      from: fromNumber,
      to: toNumber,
      motif: transfert.motif,
      langue: sessionDV?.locale || canalDV?.locale || AGENT_LANG || "fr",
      dv: canalDV ? { tenantId: canalDV.tenantId, agentSlug: canalDV.agentSlug, locale: canalDV.locale } : null,
      profilLocal: profilPizzeria(),
      accepte: false,
      sessionId: sessionIdDV,
      dialogue: "",
    });
    entree.ecrit = new Promise((r) => { entree.resoudreEcrit = r; });
    // Motif et ligne de garde AVANT l'appel REST (02/10/2026) : si Twilio arrete le flux avant de repondre,
    // finalize() lisait encore « raccroche par le client ».
    const motifAvant = endReason;
    endReason = `transfert vers ${qui}`;
    const ligne = { who: "Garde", msg: `appel transféré à ${qui} (${pourquoi})${transfert.motif ? ", motif : " + transfert.motif : ""}` };
    dialog.push(ligne);
    const base = hotePont ? `https://${hotePont}` : "";
    const appel = encodeURIComponent(callSid);
    const twiml = twimlTransfert({
      numero: reglageT.numero,
      callerId: toNumber,
      delaiSonnerie: reglageT.sonnerie,
      actionUrl: base ? `${base}/apres-transfert?appel=${appel}` : "",
      annonceUrl: base && reglageT.confirmation ? `${base}/transfert/annonce?appel=${appel}` : "",
    });
    const r = await basculerAppel({ accountSid: identifiantsT.accountSid, authToken: identifiantsT.authToken, callSid, twiml });
    if (r.ok) {
      console.log(`[transfert] appel bascule vers ${reglageT.numero} (${pourquoi}, sonnerie ${reglageT.sonnerie} s, confirmation ${reglageT.confirmation ? "oui" : "non"}) ${t()} sid=${callSid}`);
      // Filet : si Twilio ne rappelle jamais la fin du <Dial>, l'equipe doit quand meme etre prevenue.
      entree.surveillance = setTimeout(() => surveillerTransfert(callSid), (reglageT.sonnerie + 45) * 1000);
      return;
    }
    console.error(`[transfert] echec ${r.erreur} sid=${callSid}`);
    registreTransferts.retirer(callSid);
    endReason = motifAvant;
    ligne.msg = `transfert échoué : ${r.erreur}`;
    transfert = null;
    if (grok && grok.readyState === WebSocket.OPEN) {
      promptGrok("(SYSTÈME : le transfert n'a pas pu se faire. Excuse-toi en une phrase courte, puis propose de transmettre un message pour que l'équipe rappelle le client.)");
    }
  }

  // Gestion du silence : 1) "vous etes toujours la ?" ; 2) si toujours silence, conge poli puis raccroche.
  const inactivityTimer = setInterval(() => {
    // Filet : une reponse demandee qui ne vient jamais (8 s) ou qui ne se termine jamais (30 s) ne doit pas
    // garder la voix du client retenue ; Grok a deja abandonne des reponses sans response.done.
    if (TOURS_PAR_LE_PONT && generation && !finalized && !anticipation) {
      const depuis = Date.now() - generationDemandeeA;
      if ((!reponseActive && depuis > 8000) || depuis > 30000) {
        console.log(`[tour] reponse jamais terminee (${Math.round(depuis / 1000)} s), la voix du client repart ${t()} sid=${callSid}`);
        generation = false; reponseActive = false; attenteCreation = false;
        lacherRetenue();
        if (tourEnAttente && !tour) { validerTour(); demanderReponse(); }
      }
    }
    // Filets de l'anticipation : un tour tenu ouvert par des bruits, ou une annulation jamais soldee par Grok.
    if (anticipation && !finalized) {
      if (!anticipation.annulee && Date.now() - anticipation.depuis > 10000) annulerAnticipation("plus de 10 s sans fin de tour");
      else if (anticipation.annulee && Date.now() - anticipation.annuleeA > 5000) finirAnnulation(null);
    }
    if (finalized || endRequested || transfert) return; // pendant un transfert, le silence n'est pas celui du client
    if (!(grok && grok.readyState === WebSocket.OPEN && grokReady)) return;
    if (TOURS_PAR_LE_PONT && (generation || tour || tourEnAttente || outilsEnCours)) return; // l'appel n'est pas silencieux
    // Lea parle encore (reponse en cours ou audio encore en file chez Twilio) : ce n'est pas un silence du client.
    if (Date.now() < finLecture || (agentSpeaking && Date.now() - agentSpeakingSince < AGENT_SPEAKING_MAX_MS)) return;
    const idle = Date.now() - Math.max(lastCallerMs, finLecture);
    if (closingSaid && idle > 8000) { requestHangup("cloture+silence"); return; }
    if (closeTriggered) { if (idle > 25000) requestHangup("inactivite"); return; } // conge en cours, backstop
    if (idle > 15000) {
      lastCallerMs = Date.now();
      if (!checkedIn) {
        checkedIn = true;
        promptGrok("(SYSTEME : le client est silencieux. Demande-lui brievement s'il est toujours la, par exemple 'Allo, vous etes toujours la ? Je vous ecoute.', et rien d'autre. Ne termine pas sur le point d'interrogation.)");
      } else {
        closeTriggered = true;
        promptGrok("(SYSTEME : le client ne repond toujours pas. Dis une breve phrase de conge polie qui remercie pour l'appel et souhaite une bonne journee, et rien d'autre.)");
      }
    }
  }, 2000);

  async function finalize() {
    if (finalized) return;
    finalized = true;
    if (usageAppel.reponses || usageAppel.transcriptions) console.log(`[usage] modele=${modeleAppel || "-"} transcription=${CERVEAU_OPENAI ? transcriptionAppel : "-"} duree=${Math.round((Date.now() - debutAppelMs) / 1000)}s ${JSON.stringify(usageAppel)} sid=${callSid}`);
    clearInterval(inactivityTimer);
    fluxPrimaire?.couper(); fluxDoublure?.couper();
    abandonnerReponseDifferee();
    // Derniers mots du client, jamais envoyes (il a raccroche en parlant) : une ligne a eux plutot que perdus. Le
    // seul dernier message ouvert, et seulement si un tour etait en cours : les sons ignores restent hors du dialogue.
    const reste = (tour || tourEnAttente) && itemsAvantEnvoi.has(dernierItemAvantEnvoi) ? (texteDeItem.get(dernierItemAvantEnvoi) || "").trim() : "";
    if (reste) userBuf = userBuf.trim() ? `${userBuf.trim()} ${reste}` : reste;
    pushUser();
    pushAgent();
    try { if (grok && grok.readyState === WebSocket.OPEN) grok.close(); } catch {}
    if (doublure) {
      console.log(`[doublure] ${doublureGagnees} reponse(s) jouee(s) sur ${doublureDemandees} demandee(s) sid=${callSid}`);
      doublure.fermer();
      doublure = null;
    }
    if (eot) {
      console.log(`[eot] ${eotFini} tour(s) conclu(s) par le modele sur ${toursValides} valides, ${eot.resume()} sid=${callSid}`);
      eot.fermer();
    }
    if (ambiance?.msJoues) console.log(`[ambiance] « ${ambiance.libelle} », ${(ambiance.msJoues / 1000).toFixed(1)} s de fond joues sur l'appel sid=${callSid}`);
    const lignes = dialog.filter((l) => String(l.msg || "").trim()); // une place reservee a une transcription jamais arrivee reste vide
    const text = lignes.map((l) => `${l.who} : ${l.msg}`).join("\n");
    console.log(`[call] stop sid=${callSid} lignes=${lignes.length}`);
    if (process.env.JOURNAL_DIALOGUE === "1") console.log(`[dialogue]\n${text}`); // bancs seulement : jamais en production
    // Niveaux de la voix du client sur tout l'appel (paquets de 20 ms) : ce qui sert a regler SEUIL_SON_RMS
    // d'apres de vraies lignes (bruit de fond d'un portable, d'une rue, d'une cuisine).
    console.log(`[son] rms <150:${sonHisto[0]} <300:${sonHisto[1]} <600:${sonHisto[2]} <1200:${sonHisto[3]} <2400:${sonHisto[4]} >=2400:${sonHisto[5]} pendant_agent=${sonHistoAgent.join("/")} seuil=${SEUIL_SON_RMS}${TOURS_PAR_LE_PONT ? ` seuil_max=${Math.round(seuilMax)} tours=${toursValides} ignores=${toursIgnores}` : ""} sid=${callSid}`);
    if (lignes.length) pushCall({ ts: new Date().toISOString(), from: fromNumber, sid: callSid, endReason, dialog: text });
    const hasClient = lignes.some((l) => l.who === "Client");

    // TRANSFERT : l'appel continue chez Twilio. Cette partie s'ecrit maintenant, et l'entree du registre garde
    // la conversation (pour une reprise) et le fil Dale Voz (pour le compte rendu de /apres-transfert).
    const entreeTransfert = transfert?.etat === "lance" ? registreTransferts.lire(callSid) : null;
    if (entreeTransfert) {
      entreeTransfert.dialogue = lignes
        .filter((l) => l.who === "Client" || l.who === "Agent")
        .map((l) => `${l.who === "Client" ? "Client" : "Toi"} : ${l.msg}`)
        .join("\n")
        .slice(-3000);
    }

    // Dale Voz : l'appel entre dans Conversations et la minute est comptee.
    // Les lignes d'outil ne sont pas du dialogue, elles restent dans le journal du pont.
    if (canalDV) {
      const tours = lignes
        .filter((l) => l.who === "Client" || l.who === "Agent")
        .map((l) => ({ role: l.who === "Client" ? "user" : "assistant", text: l.msg }));
      // Reprise apres un transfert sans reponse : la suite s'ajoute au fil de la premiere partie, et l'alerte
      // part maintenant, avec le message que l'agent vient de prendre.
      const ditApres = reprise ? lignes.filter((l) => l.who === "Client").map((l) => l.msg).join(" ").trim().slice(-400) : "";
      const ecrit = await enregistrerAppel({
        tenantId: canalDV.tenantId,
        agentSlug: canalDV.agentSlug,
        turns: tours,
        appelId: callSid,
        sessionId: reprise?.sessionId || undefined,
        dureeMs: Date.now() - debutAppelMs,
        // Le moteur qui a parle : sans lui, Dale Voz comptait toute minute au prix de Grok (26/10/2026). La
        // lecture ElevenLabs ne s'ajoute qu'a un cerveau Grok (celle d'OpenAI est dans son tarif, Eleven parle seul).
        voix: {
          modele: modeleAppel || (CERVEAU_ELEVEN ? modeleElevenAppel : CERVEAU_OPENAI ? modeleOpenaiAppel : GROK_MODEL_IMPOSE || GROK_MODEL),
          doublure: doublureOuverte,
          lecture: !CERVEAU_ELEVEN && !CERVEAU_OPENAI && reponsesLues > 0,
        },
        userId: frPhone(fromNumber) || undefined,
        locale: canalDV.locale,
        diagnostic: reprise ? `reprise apres transfert, ${endReason}` : endReason,
        aRappeler: [
          reprise && !reprise.alerteEnvoyee
            ? texteARappeler({ issue: reprise.issue, nom: reprise.reglage?.nom, motif: reprise.motif, langue: reprise.langue, reprise: true, dit: ditApres })
            : "",
          rappelRdv,
        ].filter(Boolean).join("\n") || undefined,
        // L'objet du mail quand c'est SEULEMENT un rendez-vous a fixer (Dale Voz l'ecrit dans la langue de l'agent).
        // Avec une reprise apres transfert dans le meme appel, l'objet du transfert reste, les deux textes sont dedans.
        rappelMotif: rappelRdv && !(reprise && !reprise.alerteEnvoyee) ? "rdv" : undefined,
      });
      if (reprise) reprise.alerteEnvoyee = true;
      sessionIdDV = ecrit?.sessionId ?? null;
      console.log(`[dalevoz] ${reprise ? "reprise" : "appel"} ${sessionIdDV ? "ecrit " + sessionIdDV : "NON ecrit"} sid=${callSid}`);
    }
    if (entreeTransfert) {
      entreeTransfert.sessionId = sessionIdDV || entreeTransfert.sessionId;
      entreeTransfert.resoudreEcrit?.();
    }
    if (reprise) registreTransferts.retirer(callSid);
    if (RECAP_EXCLURE.has(String(fromNumber || "").replace(/[^\d+]/g, ""))) {
      console.log(`[recap] numero de test ${fromNumber}, pas de recap sid=${callSid}`);
    } else if ((hasClient || RECAP_APPEL_EN_ABSENCE) && N8N_RECAP_URL) {
      const payload = { dialog: text, phone: fromNumber || "inconnu", call_sid: callSid };
      // Duree et heure de debut pour TOUS les appels : les deux mails (message laisse, appel en absence) partagent
      // le meme gabarit, avec « Quand » et « Durée » (demande de Damien, 01/10/2026).
      Object.assign(payload, { duree_s: Math.round((Date.now() - debutAppelMs) / 1000), debut: new Date(debutAppelMs).toISOString() });
      if (!hasClient) payload.sans_parole = true;
      const ok = await postRecap(payload, 4); // essais immediats au raccrochage : 1s, 2s, 4s, 8s
      if (ok) console.log(`[recap] ${hasClient ? "envoye" : "appel en absence envoye"} a n8n sid=${callSid}`);
      else { pendingRecaps.push(payload); console.error(`[recap] n8n injoignable, mis en file de reessai sid=${callSid}`); }
    } else if (!hasClient) {
      console.log(`[call] raccroche sans parole, pas de recap sid=${callSid}`);
    }
  }
});

server.listen(PORT, () => console.log(`[boot] voice-reception-bridge sur :${PORT} (rate Grok ${GROK_RATE})`));

// Garde-fou des credits ElevenLabs (26/10/2026) : sous le seuil, repasse le service sur Grok et previent par mail.
// Inactif sans GARDE_CREDITS_SEUIL ou hors CERVEAU=eleven. Voir lib/garde-credits.js.
// Un transfert en cours ferme le flux Twilio mais vit dans registreTransferts : il compte comme un appel.
creerGardeCredits({ appelsEnCours: () => wss.clients.size + registreTransferts.taille() }).demarrer();
