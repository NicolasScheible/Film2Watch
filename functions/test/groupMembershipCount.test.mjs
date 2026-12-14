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

function claimRef(eventId) {
  return db.doc(`group_membership_count_claims/${eventId}`);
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

// Audit-Befund (Abschlussaudit §15/Cloud-Functions) - BEHOBEN: `onGroupMemberWritten`
// (Cloud Functions v1, "at-least-once"-Zustellung laut Google-Dokumentation)
// kann für dasselbe zugrunde liegende Create-/Delete-Event theoretisch
// MEHRFACH ausgeführt werden (Retry nach Timeout/transientem Fehler).
// `applyMembershipCountDelta` verlangt seitdem zwingend die auslösende
// `eventId` (`context.eventId`) und koppelt einen Transaktions-Claim
// (`group_membership_count_claims/{eventId}`) atomar an die Zähleränderung -
// siehe Doc-Kommentar in `groupMembershipCount.js` und README "Datenmodell
// (Gruppen)" für die vollständige Herleitung. Die folgenden Tests weisen die
// Idempotenz direkt an der exportierten Funktion nach (ein Functions-
// Emulator liefert ein Event nie zweimal aus - eine echte Doppelzustellung
// ist ausschließlich ein Produktions-Verhalten von Cloud Functions v1
// selbst, daher der direkte Aufruf statt eines simulierten Firestore-Writes).
describe('applyMembershipCountDelta - Idempotenz-Fix (Transaktions-Claim über context.eventId)', () => {
  it('dieselbe eventId zweimal (sequenziell) ausgeführt verändert den Zähler nur einmal', async () => {
    const uid = `audit-dup-seq-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;

    await applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId });
    await applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId });

    const snap = await countRef(uid).get();
    assert.equal(snap.data()?.count, 1, 'Eine erneute Zustellung derselben eventId darf den Zähler nicht nochmal ändern');
  });

  it('dieselbe eventId mehrfach parallel ausgeführt verändert den Zähler nur einmal', async () => {
    const uid = `audit-dup-par-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;

    await Promise.all([
      applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId }),
      applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId }),
      applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId }),
    ]);

    const snap = await countRef(uid).get();
    assert.equal(snap.data()?.count, 1, 'Mehrere gleichzeitige Zustellungen derselben eventId dürfen den Zähler nur einmal ändern');
  });

  it('zwei unterschiedliche Events für denselben User werden beide korrekt verarbeitet', async () => {
    const uid = `audit-two-events-${randomUUID()}`;

    await applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId: `evt-${randomUUID()}` });
    await applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId: `evt-${randomUUID()}` });

    const snap = await countRef(uid).get();
    assert.equal(snap.data()?.count, 2, 'Zwei unterschiedliche Events müssen beide zu einer Zähleränderung führen');
  });

  it('ein fehlgeschlagener Versuch markiert das Event nicht als verarbeitet - ein Retry mit derselben eventId wird korrekt nachgeholt', async () => {
    const uid = `audit-retry-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;

    // Simuliert einen fehlgeschlagenen ersten Zustellversuch (z. B. ein
    // Netzwerkfehler mitten in der Transaktion): nur `runTransaction` schlägt
    // fehl, `doc()` wird unverändert an die echte Firestore-Instanz
    // durchgereicht, damit ein späterer, echter Versuch auf demselben
    // Zustand aufsetzt.
    const failingFirestore = {
      doc: (path) => db.doc(path),
      runTransaction: () => Promise.reject(new Error('simulierter Transaktionsfehler')),
    };

    await assert.rejects(
      applyMembershipCountDelta({ firestore: failingFirestore, uid, delta: 1, eventId }),
    );

    // Nach dem fehlgeschlagenen Versuch darf weder der Zähler noch der Claim
    // existieren - Claim und Zähleränderung sind Teil derselben Transaktion,
    // ein Fehlschlag darf also nie fälschlich als "verarbeitet" markiert sein.
    const countAfterFailure = await countRef(uid).get();
    assert.equal(countAfterFailure.exists, false, 'Ein fehlgeschlagener Versuch darf den Zähler nicht anlegen');
    const claimAfterFailure = await claimRef(eventId).get();
    assert.equal(claimAfterFailure.exists, false, 'Ein fehlgeschlagener Versuch darf den Claim nicht anlegen');

    // Retry mit identischer eventId - genau das, was eine erneute Cloud-
    // Functions-Zustellung nach einem Fehlschlag wäre.
    await applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId });

    const countAfterRetry = await countRef(uid).get();
    assert.equal(countAfterRetry.data()?.count, 1, 'Der Retry mit derselben eventId muss das Delta zuverlässig genau einmal anwenden');
  });

  it('ein noch nicht existierendes Counter-Dokument wird wie bisher bei 0 initialisiert', async () => {
    const uid = `audit-missing-doc-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;

    const before = await countRef(uid).get();
    assert.equal(before.exists, false);

    await applyMembershipCountDelta({ firestore: db, uid, delta: 1, eventId });

    const after = await countRef(uid).get();
    assert.equal(after.data()?.count, 1, 'Ein fehlendes Dokument wird weiterhin wie bisher bei 0 initialisiert und dann erhöht');
  });
});

describe('onGroupMemberWritten - Gruppenlöschung verursacht keine Doppelzählung', () => {
  it('paralleles Löschen mehrerer Mitgliedschaften verringert jeden betroffenen Zähler exakt einmal', async () => {
    const suffix = Date.now();
    const groupId = `countgroup-delete-${suffix}`;
    const uid1 = `erin-${randomUUID()}`;
    const uid2 = `frank-${randomUUID()}`;
    await createGroupDoc(groupId, uid1);

    const member1Ref = db.doc(`groups/${groupId}/members/${uid1}`);
    const member2Ref = db.doc(`groups/${groupId}/members/${uid2}`);
    await member1Ref.set({ uid: uid1, role: 'admin', joined_at: now() });
    await member2Ref.set({ uid: uid2, role: 'member', joined_at: now() });

    await waitForCount(uid1, 1);
    await waitForCount(uid2, 1);

    // Simuliert GroupRepository.deleteGroup(): members + Gruppendokument
    // werden in einem Batch gelöscht - für jedes gelöschte Mitgliedsdokument
    // feuert `onGroupMemberWritten` unabhängig mit seiner eigenen eventId.
    const batch = db.batch();
    batch.delete(member1Ref);
    batch.delete(member2Ref);
    batch.delete(db.doc(`groups/${groupId}`));
    await batch.commit();

    const snap1 = await waitForCount(uid1, 0);
    const snap2 = await waitForCount(uid2, 0);
    assert.equal(snap1.data()?.count, 0);
    assert.equal(snap2.data()?.count, 0);
  });
});
