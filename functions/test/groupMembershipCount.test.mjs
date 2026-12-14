import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import admin from 'firebase-admin';
import { applyMembershipCountDelta } from '../groupMembershipCount.js';

// End-to-End-Test der echten Cloud Function `onGroupMemberWritten` (siehe
// index.js) gegen den echten Firebase Functions Emulator + Firestore
// Emulator - analog zu `matchEngine.test.mjs`. Es wird bewusst NICHT nur die
// reine `applyMembershipCountDelta`-Funktion direkt aufgerufen, sondern über
// echte Firestore-Writes der komplette Trigger-Pfad durchlaufen (§15:
// Free-Gruppen-Limit von 3, unbegrenzt für Premium).
//
// WICHTIG: anders als bei den übrigen End-to-End-Tests (matchEngine,
// notifications, moviePollEngine, ...), die alle NUR innerhalb einer per
// `Date.now()` eindeutigen groupId prüfen, liest dieser Test
// `group_membership_counts/{uid}` - einen Zähler, der GLOBAL (gruppen-
// übergreifend) pro uid geführt wird. Ein per `Date.now()` gebildeter uid
// (Millisekunden-Auflösung) kann daher mit einem gleichnamigen uid aus einem
// ANDEREN, gleichzeitig laufenden Test-File kollidieren (`node --test` führt
// mehrere *.test.mjs-Dateien parallel aus) und den erwarteten exakten
// Zählerwert verfälschen - deshalb hier zusätzlich `randomUUID()` statt nur
// eines Zeitstempels.

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'film2watch-rules-test';

let db;

before(() => {
  if (admin.apps.length === 0) {
    admin.initializeApp({ projectId: PROJECT_ID });
  }
  db = admin.firestore();
});

const now = () => new Date();

async function createGroupDoc(groupId, createdBy) {
  await db.doc(`groups/${groupId}`).set({
    id: groupId,
    name: 'Limit-Test',
    photo_url: null,
    created_by: createdBy,
    created_at: now(),
    updated_at: now(),
  });
}

function countRef(uid) {
  return db.doc(`group_membership_counts/${uid}`);
}

/**
 * Wartet, bis der (asynchrone) Zähler den erwarteten Wert erreicht hat.
 * Bewusst großzügigerer Standard-Timeout als bei `waitForMatch`/
 * `waitForPreferences` (10000ms): im Test isoliert lief jeder Fall zuverlässig
 * in unter 5s durch, aber innerhalb der VOLLEN Test-Suite (alle *.test.mjs-
 * Dateien parallel, einziger, gemeinsamer Functions-Emulator-Prozess
 * verarbeitet Trigger sequenziell) reichte 10000ms nicht immer - derselbe,
 * bereits an anderer Stelle dokumentierte Effekt, dass mehr gleichzeitig
 * laufende Functions/Tests das Trigger-Dispatch spürbar verlangsamen
 * (`assertNoMatchAfterSettling` in `matchEngine.test.mjs`).
 */
async function waitForCount(uid, expected, { timeoutMs = 20000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await countRef(uid).get();
    if (snap.exists && snap.data().count === expected) return snap;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return countRef(uid).get();
}

describe('onGroupMemberWritten (§15-Gruppen-Limit-Zähler)', () => {
  it('erhöht den Zähler beim Anlegen einer Mitgliedschaft', async () => {
    const suffix = Date.now();
    const uid = `alice-${randomUUID()}`;
    const groupId = `countgroup-${suffix}`;
    await createGroupDoc(groupId, uid);

    await db.doc(`groups/${groupId}/members/${uid}`).set({ uid, role: 'admin', joined_at: now() });

    const snap = await waitForCount(uid, 1);
    assert.equal(snap.data()?.count, 1);
  });

  it('verringert den Zähler beim Löschen einer Mitgliedschaft (Gruppe verlassen)', async () => {
    const suffix = Date.now();
    const uid = `bob-${randomUUID()}`;
    const groupId = `countgroup2-${suffix}`;
    await createGroupDoc(groupId, uid);
    const memberRef = db.doc(`groups/${groupId}/members/${uid}`);
    await memberRef.set({ uid, role: 'admin', joined_at: now() });
    await waitForCount(uid, 1);

    await memberRef.delete();

    const snap = await waitForCount(uid, 0);
    assert.equal(snap.data()?.count, 0);
  });

  it('zählt mehrere Gruppen desselben Users korrekt hoch', async () => {
    const suffix = Date.now();
    const uid = `carol-${randomUUID()}`;
    for (let i = 0; i < 3; i++) {
      const groupId = `countgroup3-${suffix}-${i}`;
      await createGroupDoc(groupId, uid);
      await db.doc(`groups/${groupId}/members/${uid}`).set({ uid, role: 'admin', joined_at: now() });
    }

    const snap = await waitForCount(uid, 3);
    assert.equal(snap.data()?.count, 3);
  });

  it('ändert den Zähler bei einer reinen Rollenänderung nicht (kein Anlegen/Löschen)', async () => {
    const suffix = Date.now();
    const uid = `dave-${randomUUID()}`;
    const groupId = `countgroup4-${suffix}`;
    await createGroupDoc(groupId, uid);
    const memberRef = db.doc(`groups/${groupId}/members/${uid}`);
    await memberRef.set({ uid, role: 'admin', joined_at: now() });
    await waitForCount(uid, 1);

    await memberRef.update({ role: 'member' });

    // Feste Wartezeit statt waitForCount mit einem falschen Zielwert - hier
    // wird bewusst geprüft, dass sich NICHTS ändert.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const snap = await countRef(uid).get();
    assert.equal(snap.data()?.count, 1);
  });
});

// Audit-Befund (Abschlussaudit §15/Cloud-Functions): `onGroupMemberWritten`
// (Cloud Functions v1, "at-least-once"-Zustellung laut Google-Dokumentation)
// kann für dasselbe zugrunde liegende Create-/Delete-Event theoretisch
// MEHRFACH ausgeführt werden (Retry nach Timeout/transientem Fehler). Anders
// als `applyUserGroupIndexEntry` (set()/delete() auf einem vollständig
// bekannten Dokumentpfad - von Natur aus idempotent) oder `markGroupAsSwiped`
// (ebenfalls set() auf bekanntem Pfad) verwendet `applyMembershipCountDelta`
// bewusst `FieldValue.increment()`, das zwar GEGEN GLEICHZEITIGE Aufrufe
// atomar ist (siehe Doc-Kommentar in groupMembershipCount.js), aber KEINEN
// Schutz gegen eine erneute Zustellung DESSELBEN Events bietet: die Funktion
// erhält kein Event-/Idempotenz-Schlüssel-Argument, mit dem sie "schon
// gesehen" von "neu" unterscheiden könnte - jeder Aufruf addiert den Delta
// bedingungslos. Dieser Test weist das direkt an der echten, exportierten
// Funktion nach (keine künstliche Doppelzustellung über den Functions-
// Emulator simulierbar - der liefert ein Event nie zweimal aus; das ist ein
// Produktions-Verhalten von Cloud Functions v1 selbst, kein Emulator-
// Verhalten). Potenzielle Auswirkung: eine seltene doppelte Zustellung
// ließe den §15-Zähler dauerhaft um 1 von der tatsächlichen Mitgliederzahl
// abweichen - je nach betroffenem Event-Typ entweder zu hoch (Free-User wird
// fälschlich eine neue Gruppe verweigert) oder zu niedrig (Free-User kann
// das Limit um eine Gruppe überschreiten). Bewusst NICHT in diesem Schritt
// behoben (Audit, keine vorschnelle Implementierung) - siehe README für die
// Klassifizierung und einen möglichen Reparaturansatz (z. B. ein
// Transaktions-Claim über die Event-ID, analog zu `claimNotification`).
describe('onGroupMemberWritten (§15-Gruppen-Limit-Zähler) - Audit: Doppelzustellung', () => {
  it('BESTÄTIGT: applyMembershipCountDelta ist nicht idempotent gegen eine erneute Zustellung desselben Events', async () => {
    const uid = `audit-dup-${randomUUID()}`;

    // Simuliert zwei Zustellungen DESSELBEN Create-Events (gleicher Delta,
    // keine zweite echte Mitgliedschaft) - exakt das, was eine "at-least-
    // once"-Wiederholung durch die Cloud-Functions-Infrastruktur wäre.
    await applyMembershipCountDelta({ firestore: db, uid, delta: 1 });
    await applyMembershipCountDelta({ firestore: db, uid, delta: 1 });

    const snap = await countRef(uid).get();
    // Tatsächliche Mitgliederzahl ist 1 (nur eine echte Mitgliedschaft wurde
    // je angelegt) - der Zähler steht aber bei 2, weil die Funktion die
    // doppelte Zustellung nicht erkennen kann. assert.equal (nicht
    // assert.notEqual) macht den Fehler absichtlich sichtbar: schlägt dieser
    // Test künftig fehl, weil der Zähler korrekt bei 1 steht, wurde die
    // Idempotenz zwischenzeitlich nachgerüstet - dann ist dieser
    // Audit-Befund behoben und dieser Test (inkl. Kommentar) sollte entfernt
    // oder umgekehrt werden.
    assert.equal(snap.data()?.count, 2, 'Erwartete, bestätigte Diskrepanz: Zähler=2 statt tatsächlich 1 Mitgliedschaft');
  });
});
