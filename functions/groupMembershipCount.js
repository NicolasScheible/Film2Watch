'use strict';

// Bewusst der modulare `firebase-admin/firestore`-Import statt
// `admin.firestore.FieldValue` (wie z. B. in `moviePollEngine.js`): dieser
// Trigger reagiert auf `groups/{groupId}/members/{memberUid}`, das Dokument,
// das in nahezu jedem Test-Setup als Allererstes geschrieben wird - dadurch
// ist `onGroupMemberWritten` typischerweise die erste jemals im Prozess
// ausgeführte Cloud Function. `admin.firestore.FieldValue` wird von
// firebase-admin erst durch eine vorherige echte Nutzung der
// Compat-Firestore-Instanz vollständig befüllt; als allererste Function im
// Prozess kam das zu spät (`Cannot read properties of undefined (reading
// 'increment')`, reproduzierbar). Der modulare Import ist synchron beim
// `require()` vollständig verfügbar und unabhängig von dieser Ladereihenfolge.
const { FieldValue } = require('firebase-admin/firestore');

/**
 * Hält `group_membership_counts/{uid}.count` aktuell (§15: Free-Gruppen-
 * Limit von 3, unbegrenzt für Premium - mit dem Produktverantwortlichen
 * abgestimmt). Wird von `onGroupMemberWritten` (siehe `functions/index.js`)
 * bei jedem Anlegen/Löschen einer `groups/{groupId}/members/{memberUid}`-
 * Mitgliedschaft aufgerufen, niemals bei einer reinen Rollenänderung
 * (Anlegen/Löschen ändert die tatsächliche Anzahl der Gruppen, ein Update
 * der Rolle nicht).
 *
 * Die serverseitige Firestore-Rule `groupMembershipCount()` liest diesen
 * Zähler synchron beim Anlegen einer neuen Mitgliedschaft - da dieser
 * Trigger asynchron NACH dem eigentlichen Schreibvorgang läuft, gibt es ein
 * eng begrenztes Zeitfenster, in dem mehrere nahezu gleichzeitige
 * Beitritte (bevor der Trigger für die vorherigen durchgelaufen ist) den
 * Zähler kurzzeitig hinter der Realität zurückbleiben lassen können. Für den
 * regulären, sequenziellen Anwendungsfall (ein User legt eine Gruppe an,
 * wartet auf Erfolg, legt die nächste an) ist das Limit exakt bei der
 * 4. Gruppe wirksam, da die reale Nutzerinteraktion immer deutlich langsamer
 * ist als die Trigger-Verarbeitung.
 *
 * Idempotenz gegen die "at-least-once"-Zustellung von Cloud Functions v1
 * (Audit-Befund, siehe README "Datenmodell (Gruppen)" - inzwischen behoben):
 * jeder Aufruf MUSS die auslösende [eventId] des Cloud-Function-Triggers
 * mitgeben (`context.eventId`, pro Trigger-Invocation eindeutig - auch bei
 * einer erneuten Zustellung DESSELBEN zugrunde liegenden Events identisch).
 * Claim (ob dieses Event schon verarbeitet wurde) und Zähleränderung laufen
 * in EINER gemeinsamen Transaktion: `group_membership_count_claims/{eventId}`
 * wird genau einmal angelegt, zusammen mit dem `FieldValue.increment()` auf
 * den Zähler. Firestore-Transaktionen sind bei einem Lese-Schreib-Konflikt
 * (zwei parallele Zustellungen desselben Events lesen beide "Claim existiert
 * noch nicht") nicht beide erfolgreich: der zuerst committende Versuch
 * gewinnt, der zweite erkennt beim Commit den zwischenzeitlich geänderten
 * Claim und wiederholt die Transaktion automatisch (Standardverhalten von
 * `runTransaction`) - beim erneuten Lesen existiert der Claim dann bereits,
 * die Transaktion endet ohne weitere Zähleränderung. Schlägt die Transaktion
 * fehl (Netzwerkfehler, Kontention über alle Retries hinaus), wird WEDER der
 * Claim noch die Zähleränderung committet (beides ist Teil derselben
 * Transaktion) - ein fehlgeschlagener Versuch kann also nie fälschlich als
 * "schon verarbeitet" markiert werden; eine spätere erneute Zustellung
 * desselben Events (gleiche eventId) wird dann korrekt nachgeholt.
 *
 * Bewusst EIN separates Claim-Dokument pro Event statt eines Feldes auf dem
 * `groups/{groupId}/members/{memberUid}`-Dokument selbst (wie beim
 * bestehenden `claimNotification`-Muster): beim Löschen einer Mitgliedschaft
 * existiert dieses Dokument zum Zeitpunkt des Triggers bereits nicht mehr,
 * ein Feld könnte dort also nicht mehr gesetzt werden.
 *
 * `group_membership_count_claims/{eventId}` wächst unbegrenzt (ein Dokument
 * pro jemals verarbeitetem Mitgliedschafts-Create/Delete) - siehe README für
 * die bewusst nicht in diesem Schritt umgesetzte Aufbewahrungsstrategie
 * (Firestore-TTL-Policy statt eigener Lösch-Logik).
 *
 * @param {{ firestore: FirebaseFirestore.Firestore, uid: string, delta: 1 | -1, eventId: string }} params
 */
async function applyMembershipCountDelta({ firestore, uid, delta, eventId }) {
  if (!eventId) {
    throw new Error('applyMembershipCountDelta: eventId ist erforderlich (Idempotenz-Claim)');
  }

  const claimRef = firestore.doc(`group_membership_count_claims/${eventId}`);
  const countRef = firestore.doc(`group_membership_counts/${uid}`);

  await firestore.runTransaction(async (transaction) => {
    const claimSnap = await transaction.get(claimRef);
    if (claimSnap.exists) return;

    transaction.set(claimRef, { uid, delta, processed_at: FieldValue.serverTimestamp() });
    transaction.set(countRef, { count: FieldValue.increment(delta) }, { merge: true });
  });
}

module.exports = { applyMembershipCountDelta };
