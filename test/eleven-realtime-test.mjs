// Banc des fonctions d'Eleven Realtime (lib/eleven-realtime.js), sans reseau.
// node test/eleven-realtime-test.mjs
import assert from "assert";
import { creerPartNouvelle, sansBalisesEleven, urlRealtimeEleven } from "../lib/eleven-realtime.js";

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; console.log("ok - " + msg); };

// Transcription cumulative : les trois premiers tours du banc de Dany (20/10/2026), textes reels d'Eleven.
{
  const neuf = creerPartNouvelle();
  const t1 = "Oui, bonjour. J'ai une pompe de relevage dans mon sous-sol qui ne se déclenche plus. Il me faudrait un devis pour la remplacer.";
  const t2 = t1 + "Mohamed Lallouche.";
  const t3 = t2 + "Alors, c'est M-O-H-A-M-E-D point L-A deux L-O-U-C-H-E arobase gmail point com.";
  ok(neuf(t1) === t1, "premier tour : le texte entier");
  ok(neuf(t2) === "Mohamed Lallouche.", "deuxieme tour : la phrase recollee sans espace est coupee au bon mot");
  ok(neuf(t3) === "Alors, c'est M-O-H-A-M-E-D point L-A deux L-O-U-C-H-E arobase gmail point com.", "troisieme tour : l'email epele seul");
  ok(neuf(t3) === "", "meme texte renvoye : rien de neuf");
  ok(neuf(t3 + "Oui, c'est ça.") === "Oui, c'est ça.", "suite apres un doublon");
}
{
  const neuf = creerPartNouvelle();
  neuf("J'habite à Herblay.");
  ok(neuf("J'habite à Herblay.Oui, c'est bien ça.") === "Oui, c'est bien ça.", "casse et ponctuation sans effet sur la comparaison");
  ok(neuf("J'HABITE A HERBLAY. Oui c'est bien ça. Merci.") === "Merci.", "accents et casse retouches par la STT : on garde la suite");
}
{
  // Eleven retouche le debut (plus de 40 % des mots precedents changent) : on garde ce qui depasse l'ancien total.
  const neuf = creerPartNouvelle();
  neuf("un deux trois quatre cinq");
  ok(neuf("1 2 3 quatre cinq six sept") === "1 2 3 quatre cinq six sept", "debut retouche (03/12) : la phrase reste entiere, jamais coupee au hasard");
}
// Messages NON cumulatifs (appels de controle du 03/12/2026, Motralec) : chaque phrase doit arriver entiere.
{
  const neuf = creerPartNouvelle();
  ok(neuf("Bonjour, c'est la société Transpart, j'appelle pour une facture qui n'a pas été réglée.", "i1") === "Bonjour, c'est la société Transpart, j'appelle pour une facture qui n'a pas été réglée.", "facture : premiere phrase");
  ok(neuf("Martin Leroy.", "i2") === "Martin Leroy.", "facture : le nom court apres une longue phrase n'est plus perdu");
  ok(neuf("Oui c'est bien ça, merci au revoir.", "i3") === "Oui c'est bien ça, merci au revoir.", "facture : la fin n'est plus tronquee");
}
{
  const neuf = creerPartNouvelle();
  neuf("J'ai un colis. Est-ce qu'il y a quelqu'un là-bas, encore ?", "a");
  ok(neuf("Saoui.", "b") === "Saoui.", "livreur : le nom donne seul est garde");
  ok(neuf("Oui.", "c") === "Oui.", "un oui seul");
  ok(neuf("Oui, c'est bien ça.", "d") === "Oui, c'est bien ça.", "un oui court ne fait pas couper la phrase suivante");
  ok(neuf("Allô ?", "e") === "Allô ?" && neuf("Allô ?", "f") === "Allô ?", "deux messages identiques et courts : tous deux gardes");
}
// .updated puis .completed d'un meme message : meme texte, rien d'efface.
{
  const neuf = creerPartNouvelle();
  neuf("Bonjour, je viens chercher une commande à l'agence.", "m1");
  ok(neuf("Martin", "m2") === "Martin", "provisoire");
  ok(neuf("Martin Leroy.", "m2") === "Martin Leroy.", "final du meme message : texte complet, pas vide");
  ok(neuf("Martin Leroy.", "m2") === "Martin Leroy.", "final renvoye deux fois : identique");
}
// Cumulatif avec identifiants de message : toujours bien decoupe.
{
  const neuf = creerPartNouvelle();
  const t1 = "Oui, bonjour. J'ai une pompe de relevage dans mon sous-sol qui ne se déclenche plus.";
  ok(neuf(t1, "c1") === t1, "cumulatif : premier");
  ok(neuf(t1 + "Mohamed Lallouche.", "c2") === "Mohamed Lallouche.", "cumulatif : suite seule");
  ok(neuf(t1 + "Mohamed Lallouche.", "c2") === "Mohamed Lallouche.", "cumulatif : final du meme message identique");
  ok(neuf(t1 + "Mohamed Lallouche.Oui.", "c3") === "Oui.", "cumulatif : message suivant");
}
{
  const neuf = creerPartNouvelle();
  ok(neuf("") === "", "texte vide : vide");
  ok(neuf("Allô ?") === "Allô ?", "premier mot");
}

// Balises de jeu glissees dans les reponses
ok(sansBalisesEleven("Je note. [friendly] Pourriez-vous me donner votre adresse ?") === "Je note. Pourriez-vous me donner votre adresse ?", "balise [friendly] retiree");
ok(sansBalisesEleven("Bonjour ! Je suis Dany. [happy] Je peux") === "Bonjour ! Je suis Dany. Je peux", "balise [happy] retiree");
ok(sansBalisesEleven("L, A, [deux] L") === "L, A, L", "crochets d'un seul mot retires aussi (aucune epellation ne les utilise)");
ok(sansBalisesEleven("Le tableau [1] suffit") === "Le tableau [1] suffit", "crochets avec un chiffre conserves");
ok(sansBalisesEleven("[Désolé] Je suis bien là.").trim() === "Je suis bien là.", "balise accentuee retiree (appel du 05/11/2026)");
ok(sansBalisesEleven("Très bien. [d'un ton posé] Votre nom ?") === "Très bien. Votre nom ?", "balise francaise avec apostrophe retiree");
ok(sansBalisesEleven("Je vais chiffrer votre commande. [chiffrer_commande]") === "Je vais chiffrer votre commande. ", "nom d'outil ecrit entre crochets retire");
ok(sansBalisesEleven("[heure_souhaitee]\nJe note deux Regina.").trim() === "Je note deux Regina.", "argument d'outil ecrit entre crochets retire");

ok(urlRealtimeEleven("eleven_realtime_v1_max") === "wss://api.elevenlabs.io/v1/convai/realtime?model=eleven_realtime_v1_max", "adresse du WebSocket");
console.log(`\n${n} verifications passees`);
