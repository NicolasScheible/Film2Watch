import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';

// Testet die tatsächliche firestore.rules-Datei des Repos gegen den echten
// lokalen Firestore-Emulator für das Gruppen-System (Abschnitt 23 der
// Schritt-4-Anforderungen).

let testEnv;
const now = () => new Date();

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'film2watch-rules-test',
    firestore: {
      rules: readFileSync('../firestore.rules', 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  });

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await db.doc('groups/g1').set({
      id: 'g1',
      name: 'Filmabend',
      photo_url: null,
      created_by: 'alice',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('groups/g1/members/alice').set({ uid: 'alice', role: 'admin', joined_at: now() });
    await db.doc('groups/g1/members/bob').set({ uid: 'bob', role: 'member', joined_at: now() });
    // alice und carol sind Freunde, alice und dave nicht.
    await db.doc('friendships/alice_carol').set({ uids: ['alice', 'carol'], createdAt: now() });

    // Fixtures für das §15-Gruppen-Limit (max. 3 Gruppen für Free-User,
    // unbegrenzt für Premium) - eigene, unbenutzte User (erin/frank/gina),
    // damit diese Tests nicht mit den obigen Gruppen-Tests interferieren.
    // `group_membership_counts` simuliert hier direkt das Ergebnis des
    // Cloud-Function-Triggers `onGroupMemberWritten`, ohne ihn auszuführen -
    // die Rules selbst kennen nur den gespeicherten Zählerwert.
    await db.doc('group_membership_counts/erin').set({ count: 3 });
    await db.doc('group_membership_counts/frank').set({ count: 3 });
    await db.doc('premium_status/frank').set({ is_premium: true });
    await db.doc('group_membership_counts/gina').set({ count: 2 });

    await db.doc('groups/limit-admin-free').set({
      id: 'limit-admin-free',
      name: 'Limit-Test',
      photo_url: null,
      created_by: 'erin',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('groups/limit-admin-premium').set({
      id: 'limit-admin-premium',
      name: 'Limit-Test',
      photo_url: null,
      created_by: 'frank',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('groups/limit-admin-under').set({
      id: 'limit-admin-under',
      name: 'Limit-Test',
      photo_url: null,
      created_by: 'gina',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('groups/limit-invite-free').set({
      id: 'limit-invite-free',
      name: 'Limit-Test',
      photo_url: null,
      created_by: 'alice',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('group_invitations/limit-invite-free_erin').set({
      groupId: 'limit-invite-free',
      inviterUid: 'alice',
      inviteeUid: 'erin',
      createdAt: now(),
    });
    await db.doc('groups/limit-invite-premium').set({
      id: 'limit-invite-premium',
      name: 'Limit-Test',
      photo_url: null,
      created_by: 'alice',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('group_invitations/limit-invite-premium_frank').set({
      groupId: 'limit-invite-premium',
      inviterUid: 'alice',
      inviteeUid: 'frank',
      createdAt: now(),
    });

    // Fixtures für §4 ("gemeinsame Gruppen" im Freundes-Profil): heidi und
    // ivan haben eine gemeinsame Gruppe; ivan ist zusätzlich (ohne heidi)
    // Mitglied einer zweiten Gruppe mit judy - diese darf heidi niemals über
    // eine `members`-Collection-Group-Query nach ivans uid zu sehen bekommen.
    await db.doc('groups/heidi-ivan-shared').set({
      id: 'heidi-ivan-shared',
      name: 'Gemeinsame Gruppe',
      photo_url: null,
      created_by: 'heidi',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('groups/heidi-ivan-shared/members/heidi').set({
      uid: 'heidi',
      role: 'admin',
      joined_at: now(),
    });
    await db.doc('groups/heidi-ivan-shared/members/ivan').set({
      uid: 'ivan',
      role: 'member',
      joined_at: now(),
    });
    await db.doc('groups/ivan-judy-only').set({
      id: 'ivan-judy-only',
      name: 'Nicht gemeinsame Gruppe',
      photo_url: null,
      created_by: 'ivan',
      created_at: now(),
      updated_at: now(),
    });
    await db.doc('groups/ivan-judy-only/members/ivan').set({
      uid: 'ivan',
      role: 'admin',
      joined_at: now(),
    });
    await db.doc('groups/ivan-judy-only/members/judy').set({
      uid: 'judy',
      role: 'member',
      joined_at: now(),
    });

    // User-Group-Index (PO-Entscheidung, Variante B): simuliert direkt das
    // Ergebnis des Cloud-Function-Triggers `onGroupMemberWritten`
    // (`functions/userGroupIndex.js`), ohne ihn selbst auszuführen - genau
    // wie `group_membership_counts` oben das Ergebnis von
    // `groupMembershipCount.js` simuliert. Diese Rules-Tests prüfen
    // ausschließlich die Zugriffsrechte auf den Index, nicht seine Pflege
    // (dafür: `functions/test/userGroupIndex.test.mjs`).
    await db.doc('users/heidi/groups/heidi-ivan-shared').set({ groupId: 'heidi-ivan-shared' });
    await db.doc('users/ivan/groups/heidi-ivan-shared').set({ groupId: 'heidi-ivan-shared' });
    await db.doc('users/ivan/groups/ivan-judy-only').set({ groupId: 'ivan-judy-only' });
    await db.doc('users/judy/groups/ivan-judy-only').set({ groupId: 'ivan-judy-only' });

    // Fixtures für GroupRepository.deleteGroup() (Bugfix: die Methode
    // fragte zuvor group_invitations per `where('groupId', ...)` ab, was
    // Firestore als Query pauschal mit permission-denied ablehnt - auch für
    // den Admin, der selbst der Inviter ist - siehe GroupRepository.deleteGroup()
    // Doc-Kommentar und README "Datenmodell (Gruppen)"). deleteGroup() räumt offene Einladungen
    // seitdem bewusst NICHT mehr aktiv auf (siehe Doc-Kommentar dort);
    // jeder dieser Tests simuliert exakt den Batch (members löschen +
    // Gruppendokument löschen), den GroupRepository.deleteGroup() ausführt.
    await db.doc('groups/delgroup-a').set({
      id: 'delgroup-a', name: 'Ohne Einladungen', photo_url: null,
      created_by: 'alice', created_at: now(), updated_at: now(),
    });
    await db.doc('groups/delgroup-a/members/alice').set({ uid: 'alice', role: 'admin', joined_at: now() });
    await db.doc('groups/delgroup-a/members/bob').set({ uid: 'bob', role: 'member', joined_at: now() });

    await db.doc('groups/delgroup-b').set({
      id: 'delgroup-b', name: 'Eine offene Einladung', photo_url: null,
      created_by: 'alice', created_at: now(), updated_at: now(),
    });
    await db.doc('groups/delgroup-b/members/alice').set({ uid: 'alice', role: 'admin', joined_at: now() });
    await db.doc('groups/delgroup-b/members/bob').set({ uid: 'bob', role: 'member', joined_at: now() });
    await db.doc('group_invitations/delgroup-b_carol').set({
      groupId: 'delgroup-b', inviterUid: 'alice', inviteeUid: 'carol', createdAt: now(),
    });

    await db.doc('groups/delgroup-c').set({
      id: 'delgroup-c', name: 'Mehrere offene Einladungen', photo_url: null,
      created_by: 'alice', created_at: now(), updated_at: now(),
    });
    await db.doc('groups/delgroup-c/members/alice').set({ uid: 'alice', role: 'admin', joined_at: now() });
    await db.doc('group_invitations/delgroup-c_erin').set({
      groupId: 'delgroup-c', inviterUid: 'alice', inviteeUid: 'erin', createdAt: now(),
    });
    await db.doc('group_invitations/delgroup-c_frank').set({
      groupId: 'delgroup-c', inviterUid: 'alice', inviteeUid: 'frank', createdAt: now(),
    });

    await db.doc('groups/delgroup-e').set({
      id: 'delgroup-e', name: 'Unberechtigter Löschversuch', photo_url: null,
      created_by: 'alice', created_at: now(), updated_at: now(),
    });
    await db.doc('groups/delgroup-e/members/alice').set({ uid: 'alice', role: 'admin', joined_at: now() });
    await db.doc('groups/delgroup-e/members/bob').set({ uid: 'bob', role: 'member', joined_at: now() });

    // Fixtures für den Invitee-Preview-Bug (Bugfix: groups/{groupId} read
    // erlaubte bisher ausschließlich isGroupMember(groupId) - ein
    // Eingeladener konnte die Gruppe VOR Annahme der Einladung nicht lesen,
    // wodurch GroupInvitationsScreen (liest groups/{groupId} für Name/Bild)
    // für jede offene Einladung permission-denied bekam und die Kachel
    // dadurch leer blieb. hasOpenInvitation(groupId) erlaubt jetzt
    // zusätzlich das Lesen bei einer noch offenen, eindeutig an den
    // authentifizierten Nutzer gerichteten Einladung (deterministische
    // Dokument-ID "{groupId}_{uid}" - siehe firestore.rules).
    await db.doc('groups/preview-g1').set({
      id: 'preview-g1', name: 'Vorschau-Testgruppe', photo_url: null,
      created_by: 'quinn', created_at: now(), updated_at: now(),
    });
    await db.doc('groups/preview-g1/members/quinn').set({ uid: 'quinn', role: 'admin', joined_at: now() });
    await db.doc('groups/preview-g1/members/rachel').set({ uid: 'rachel', role: 'member', joined_at: now() });
    await db.doc('group_invitations/preview-g1_sam').set({
      groupId: 'preview-g1', inviterUid: 'quinn', inviteeUid: 'sam', createdAt: now(),
    });

    // Zweite, komplett unabhängige Gruppe: sam hat hier keine Einladung und
    // ist kein Mitglied - belegt, dass eine Einladung zu preview-g1 keinen
    // Lesezugriff auf andere Gruppen gewährt.
    await db.doc('groups/preview-g2').set({
      id: 'preview-g2', name: 'Fremde Gruppe', photo_url: null,
      created_by: 'quinn', created_at: now(), updated_at: now(),
    });
    await db.doc('groups/preview-g2/members/quinn').set({ uid: 'quinn', role: 'admin', joined_at: now() });

    // victor hatte eine Einladung, die bereits abgelehnt/gelöscht wurde
    // (hier direkt nach dem Anlegen wieder gelöscht) - kein weiterer
    // Vorschau-Zugriff danach.
    await db.doc('group_invitations/preview-g1_victor').set({
      groupId: 'preview-g1', inviterUid: 'quinn', inviteeUid: 'victor', createdAt: now(),
    });
    await db.doc('group_invitations/preview-g1_victor').delete();
  });
});

after(async () => {
  await testEnv.cleanup();
});

describe('groups/{groupId}', () => {
  it('lehnt unauthentifizierten Zugriff ab', async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(db.doc('groups/g1').get());
  });

  it('erlaubt einem Mitglied das Lesen', async () => {
    const db = testEnv.authenticatedContext('bob').firestore();
    await assertSucceeds(db.doc('groups/g1').get());
  });

  it('lehnt das Lesen durch ein Nicht-Mitglied ab', async () => {
    const db = testEnv.authenticatedContext('carol').firestore();
    await assertFails(db.doc('groups/g1').get());
  });

  it('erlaubt dem Admin, die Gruppe umzubenennen', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    await assertSucceeds(
      db.doc('groups/g1').update({ name: 'Filmabend Deluxe', updated_at: now() }),
    );
  });

  it('lehnt es ab, dass ein normales Mitglied die Gruppe verändert', async () => {
    const db = testEnv.authenticatedContext('bob').firestore();
    await assertFails(db.doc('groups/g1').update({ name: 'Gehackt', updated_at: now() }));
  });

  it('lehnt es ab, dass ein Nicht-Mitglied eine fremde Gruppe verändert', async () => {
    const db = testEnv.authenticatedContext('carol').firestore();
    await assertFails(db.doc('groups/g1').update({ name: 'Gehackt', updated_at: now() }));
  });
});

// Bugfix: Invitee-Preview. GroupInvitationsScreen liest groups/{groupId},
// um Name/Bild einer offenen Einladung anzuzeigen - das war bisher für
// JEDEN Eingeladenen blockiert, weil groups/{groupId} read ausschließlich
// isGroupMember(groupId) erlaubte. hasOpenInvitation(groupId) (siehe
// firestore.rules) erlaubt das Lesen jetzt zusätzlich bei einer noch
// offenen, eindeutig an den authentifizierten Nutzer gerichteten
// Einladung. Siehe Fixtures oben (preview-g1/preview-g2/quinn/rachel/sam/
// victor) für den Aufbau.
describe('groups/{groupId} read - Invitee-Preview vor Annahme der Einladung', () => {
  it('A) erlaubt einem Gruppenmitglied weiterhin das Lesen', async () => {
    const db = testEnv.authenticatedContext('rachel').firestore();
    await assertSucceeds(db.doc('groups/preview-g1').get());
  });

  it('B) erlaubt einem Eingeladenen mit gültiger offener Einladung das Lesen', async () => {
    const db = testEnv.authenticatedContext('sam').firestore();
    await assertSucceeds(db.doc('groups/preview-g1').get());
  });

  it('C) lehnt das Lesen ab, wenn weder Mitgliedschaft noch Einladung vorliegen', async () => {
    const db = testEnv.authenticatedContext('tina').firestore();
    await assertFails(db.doc('groups/preview-g1').get());
  });

  it('D) eine Einladung zu preview-g1 erlaubt nicht das Lesen von preview-g2', async () => {
    const db = testEnv.authenticatedContext('sam').firestore();
    await assertFails(db.doc('groups/preview-g2').get());
  });

  it('E) ein tatsächliches Mitglied (ohne verbleibendes Einladungsdokument) kann weiterhin lesen', async () => {
    // rachel ist Mitglied und hat (wie im echten acceptInvitation()-Batch)
    // kein group_invitations-Dokument mehr - Fixtures oben legen sie direkt
    // als Mitglied an, ohne je eine Einladung für sie zu erzeugen.
    const db = testEnv.authenticatedContext('rachel').firestore();
    await assertSucceeds(db.doc('groups/preview-g1').get());
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const invitation = await context.firestore().doc('group_invitations/preview-g1_rachel').get();
      if (invitation.exists) throw new Error('Testannahme verletzt: rachel sollte keine Einladung haben.');
    });
  });

  it('F) nach Ablehnen/Löschen der Einladung ist kein weiterer Vorschau-Zugriff möglich', async () => {
    const db = testEnv.authenticatedContext('victor').firestore();
    await assertFails(db.doc('groups/preview-g1').get());
  });

  it('G) ein Fremder kann sich keine Einladung ausstellen, um sich Lesezugriff zu verschaffen', async () => {
    const db = testEnv.authenticatedContext('walter').firestore();
    await assertFails(
      db.doc('group_invitations/preview-g1_walter').set({
        groupId: 'preview-g1',
        inviterUid: 'walter',
        inviteeUid: 'walter',
        createdAt: now(),
      }),
    );
    await assertFails(db.doc('groups/preview-g1').get());
  });

  it('H) ein Fremder kann die Gruppen-Collection nicht pauschal auflisten, um Daten abzugreifen', async () => {
    const db = testEnv.authenticatedContext('walter').firestore();
    await assertFails(db.collection('groups').get());
  });
});

describe('groups/{groupId}/members/{uid}', () => {
  it('lehnt es ab, dass ein Fremder sich selbst als Mitglied einträgt (ohne Einladung)', async () => {
    const db = testEnv.authenticatedContext('dave').firestore();
    await assertFails(
      db.doc('groups/g1/members/dave').set({ uid: 'dave', role: 'member', joined_at: now() }),
    );
  });

  it('lehnt es ab, dass ein normales Mitglied eine fremde Rolle manipuliert', async () => {
    const db = testEnv.authenticatedContext('bob').firestore();
    await assertFails(db.doc('groups/g1/members/alice').update({ role: 'member' }));
  });
});

describe('group_invitations/{invitationId}', () => {
  it('erlaubt dem Admin, einen Freund einzuladen', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    await assertSucceeds(
      db.doc('group_invitations/g1_carol').set({
        groupId: 'g1',
        inviterUid: 'alice',
        inviteeUid: 'carol',
        createdAt: now(),
      }),
    );
  });

  it('lehnt die Einladung eines Nicht-Freundes ab', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    await assertFails(
      db.doc('group_invitations/g1_dave').set({
        groupId: 'g1',
        inviterUid: 'alice',
        inviteeUid: 'dave',
        createdAt: now(),
      }),
    );
  });

  it('lehnt eine doppelte Einladung an dieselbe Person ab', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    await assertFails(
      db.doc('group_invitations/g1_carol').set({
        groupId: 'g1',
        inviterUid: 'alice',
        inviteeUid: 'carol',
        createdAt: now(),
      }),
    );
  });

  it('lehnt es ab, dass ein normales Mitglied Einladungen verschickt', async () => {
    const db = testEnv.authenticatedContext('bob').firestore();
    await assertFails(
      db.doc('group_invitations/g1_carol_bob').set({
        groupId: 'g1',
        inviterUid: 'bob',
        inviteeUid: 'carol',
        createdAt: now(),
      }),
    );
  });

  it('erlaubt der eingeladenen Person, die echte Einladung anzunehmen', async () => {
    const db = testEnv.authenticatedContext('carol').firestore();
    await assertSucceeds(
      db.doc('groups/g1/members/carol').set({ uid: 'carol', role: 'member', joined_at: now() }),
    );
  });
});

// Bugfix: GroupRepository.deleteGroup() darf nicht mehr versuchen,
// group_invitations per Query nach groupId zu löschen (siehe Fixtures oben
// für die Begründung). Jeder Test hier bildet exakt den Batch nach, den
// deleteGroup() jetzt ausführt (members löschen + Gruppendokument löschen),
// und prüft zusätzlich, dass eine eventuell vorhandene Einladung davon
// unberührt bleibt (bewusst in Kauf genommene, dokumentierte Nebenwirkung).
describe('GroupRepository.deleteGroup() - Löschen trotz offener Einladungen', () => {
  it('A) löscht eine Gruppe ohne offene Einladungen erfolgreich', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    const batch = db.batch();
    batch.delete(db.doc('groups/delgroup-a/members/alice'));
    batch.delete(db.doc('groups/delgroup-a/members/bob'));
    batch.delete(db.doc('groups/delgroup-a'));
    await assertSucceeds(batch.commit());

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const checkDb = context.firestore();
      const group = await checkDb.doc('groups/delgroup-a').get();
      const member = await checkDb.doc('groups/delgroup-a/members/alice').get();
      if (group.exists || member.exists) {
        throw new Error('Gruppe/Mitgliedschaft wurden nicht vollständig gelöscht.');
      }
    });
  });

  it('B) löscht eine Gruppe mit einer offenen Einladung erfolgreich - die Einladung bleibt bewusst bestehen', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    const batch = db.batch();
    batch.delete(db.doc('groups/delgroup-b/members/alice'));
    batch.delete(db.doc('groups/delgroup-b/members/bob'));
    batch.delete(db.doc('groups/delgroup-b'));
    await assertSucceeds(batch.commit());

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const checkDb = context.firestore();
      const group = await checkDb.doc('groups/delgroup-b').get();
      if (group.exists) throw new Error('Gruppe wurde nicht gelöscht.');
      const invitation = await checkDb.doc('group_invitations/delgroup-b_carol').get();
      if (!invitation.exists) {
        throw new Error('Die offene Einladung hätte (bewusst) erhalten bleiben müssen.');
      }
    });
  });

  it('C) löscht eine Gruppe mit mehreren offenen Einladungen erfolgreich', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    const batch = db.batch();
    batch.delete(db.doc('groups/delgroup-c/members/alice'));
    batch.delete(db.doc('groups/delgroup-c'));
    await assertSucceeds(batch.commit());

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const checkDb = context.firestore();
      const group = await checkDb.doc('groups/delgroup-c').get();
      if (group.exists) throw new Error('Gruppe wurde nicht gelöscht.');
      const erin = await checkDb.doc('group_invitations/delgroup-c_erin').get();
      const frank = await checkDb.doc('group_invitations/delgroup-c_frank').get();
      if (!erin.exists || !frank.exists) {
        throw new Error('Beide offenen Einladungen hätten (bewusst) erhalten bleiben müssen.');
      }
    });
  });

  it('E) verbietet es einem Nicht-Admin, die Gruppe zu löschen', async () => {
    const db = testEnv.authenticatedContext('bob').firestore();
    const batch = db.batch();
    batch.delete(db.doc('groups/delgroup-e/members/alice'));
    batch.delete(db.doc('groups/delgroup-e/members/bob'));
    batch.delete(db.doc('groups/delgroup-e'));
    await assertFails(batch.commit());

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const checkDb = context.firestore();
      const group = await checkDb.doc('groups/delgroup-e').get();
      if (!group.exists) {
        throw new Error('Die Gruppe wurde trotz fehlgeschlagenem Batch gelöscht (Teilzustand).');
      }
    });
  });

  it('F) verbietet es weiterhin, Einladungen einer fremden Gruppe über groupId aufzulisten (Regression)', async () => {
    const db = testEnv.authenticatedContext('alice').firestore();
    await assertFails(
      db.collection('group_invitations').where('groupId', '==', 'delgroup-c').get(),
    );
  });

  it('F) verbietet es einem Fremden, eine einzelne Einladung einer anderen Gruppe zu lesen oder zu löschen', async () => {
    const db = testEnv.authenticatedContext('bob').firestore();
    await assertFails(db.doc('group_invitations/delgroup-c_erin').get());
    await assertFails(db.doc('group_invitations/delgroup-c_erin').delete());
  });
});

describe('§15-Gruppen-Limit: groups/{groupId}/members/{uid} create', () => {
  it('lehnt es ab, dass ein Free-User mit bereits 3 Gruppen eine weitere Gruppe anlegt', async () => {
    const db = testEnv.authenticatedContext('erin').firestore();
    await assertFails(
      db.doc('groups/limit-admin-free/members/erin').set({ uid: 'erin', role: 'admin', joined_at: now() }),
    );
  });

  it('erlaubt es einem Premium-User mit bereits 3 Gruppen, eine weitere Gruppe anzulegen', async () => {
    const db = testEnv.authenticatedContext('frank').firestore();
    await assertSucceeds(
      db.doc('groups/limit-admin-premium/members/frank').set({ uid: 'frank', role: 'admin', joined_at: now() }),
    );
  });

  it('erlaubt es einem Free-User mit erst 2 Gruppen, eine 3. Gruppe anzulegen', async () => {
    const db = testEnv.authenticatedContext('gina').firestore();
    await assertSucceeds(
      db.doc('groups/limit-admin-under/members/gina').set({ uid: 'gina', role: 'admin', joined_at: now() }),
    );
  });

  it('lehnt es ab, dass ein Free-User mit bereits 3 Gruppen eine Einladung annimmt', async () => {
    const db = testEnv.authenticatedContext('erin').firestore();
    await assertFails(
      db.doc('groups/limit-invite-free/members/erin').set({ uid: 'erin', role: 'member', joined_at: now() }),
    );
  });

  it('erlaubt es einem Premium-User mit bereits 3 Gruppen, eine Einladung anzunehmen', async () => {
    const db = testEnv.authenticatedContext('frank').firestore();
    await assertSucceeds(
      db.doc('groups/limit-invite-premium/members/frank').set({ uid: 'frank', role: 'member', joined_at: now() }),
    );
  });
});

// PO-Entscheidung (Variante B der Architektur-Analyse): "gemeinsame Gruppen"
// und die allgemeine Gruppenzugehörigkeit werden nicht mehr über eine
// `collectionGroup('members').where('uid', ...)`-Query bestimmt (siehe
// README, Abschnitt "Vorbestehender technischer Befund" - diese Query wird
// von Firestore als Query pauschal mit permission-denied abgelehnt), sondern
// über den serverseitig gepflegten Index `users/{uid}/groups/{groupId}`.
// Diese Tests prüfen exakt das dafür nötige Sicherheitsmodell: nur der
// eigene Owner darf seinen eigenen Index lesen, niemals den eines anderen
// Users, und kein Client darf den Index selbst schreiben.
describe('§4: User-Group-Index users/{uid}/groups/{groupId}', () => {
  it('erlaubt es einem User, den eigenen Index-Eintrag zu lesen', async () => {
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertSucceeds(db.doc('users/heidi/groups/heidi-ivan-shared').get());
  });

  it('verbietet es einem User, den Index-Eintrag eines anderen Users zu lesen', async () => {
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertFails(db.doc('users/ivan/groups/heidi-ivan-shared').get());
  });

  it('verbietet es einem User, über den eigenen Index-Pfad eine fremde, nicht gemeinsame Gruppe des Freundes zu lesen', async () => {
    // heidi darf ivans Index nicht lesen und kann daher strukturell nie
    // erfahren, dass "ivan-judy-only" existiert - unabhängig davon, welchen
    // Pfad sie ausprobiert.
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertFails(db.doc('users/ivan/groups/ivan-judy-only').get());
  });

  it('verbietet es dem Client, einen Index-Eintrag selbst anzulegen', async () => {
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertFails(db.doc('users/heidi/groups/faked-group').set({ groupId: 'faked-group' }));
  });

  it('verbietet es dem Client, einen Index-Eintrag selbst zu ändern', async () => {
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertFails(
      db.doc('users/heidi/groups/heidi-ivan-shared').update({ groupId: 'anders' }),
    );
  });

  it('verbietet es dem Client, einen Index-Eintrag selbst zu löschen', async () => {
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertFails(db.doc('users/heidi/groups/heidi-ivan-shared').delete());
  });

  it('lässt die bestehende members-Regel unverändert: ein Nutzer darf ein members-Dokument nur lesen, wenn er selbst Mitglied dieser Gruppe ist', async () => {
    // Regressionstest zur PO-Vorgabe "keine Änderung an der bestehenden
    // Gruppen-/Member-Rule, die deren Sicherheit abschwächt": heidi ist
    // NICHT Mitglied von "ivan-judy-only" und darf dort weiterhin nichts
    // lesen, obwohl sie über ihren eigenen Index prinzipiell weiß, dass sie
    // mit ivan in "heidi-ivan-shared" gemeinsam ist.
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertFails(db.doc('groups/ivan-judy-only/members/ivan').get());
  });

  it('erlaubt weiterhin den direkten Members-Read für die eigene, im Index bekannte Gruppe (Grundlage von watchCommonGroups)', async () => {
    // heidi ist Mitglied von "heidi-ivan-shared" (steht in ihrem eigenen
    // Index) und darf daher direkt prüfen, ob ivan dort ebenfalls Mitglied
    // ist - exakt der von GroupRepository.watchCommonGroups verwendete Weg.
    const db = testEnv.authenticatedContext('heidi').firestore();
    await assertSucceeds(db.doc('groups/heidi-ivan-shared/members/ivan').get());
  });
});

describe('group_membership_counts/{uid}', () => {
  it('erlaubt dem eigenen User nur das Lesen', async () => {
    const db = testEnv.authenticatedContext('erin').firestore();
    await assertSucceeds(db.doc('group_membership_counts/erin').get());
  });

  it('lehnt das Lesen eines fremden Zählers ab', async () => {
    const db = testEnv.authenticatedContext('frank').firestore();
    await assertFails(db.doc('group_membership_counts/erin').get());
  });

  it('lehnt jeden clientseitigen Schreibzugriff ab, auch auf den eigenen Zähler', async () => {
    const db = testEnv.authenticatedContext('erin').firestore();
    await assertFails(db.doc('group_membership_counts/erin').set({ count: 0 }));
  });
});

// Idempotenz-Claims für `group_membership_counts` (Audit-Befund, siehe
// README "Datenmodell (Gruppen)" - inzwischen behoben über
// `functions/groupMembershipCount.js`). Reines internes
// Server-Implementierungsdetail ohne jeden fachlichen Wert für einen
// Client - analog zu `group_membership_counts` selbst vollständig
// client-unzugänglich.
describe('group_membership_count_claims/{eventId}', () => {
  it('lehnt jeden clientseitigen Lesezugriff ab, auch auf einen eigenen Claim', async () => {
    const db = testEnv.authenticatedContext('erin').firestore();
    await assertFails(db.doc('group_membership_count_claims/evt-1').get());
  });

  it('lehnt jeden clientseitigen Schreibzugriff ab', async () => {
    const db = testEnv.authenticatedContext('erin').firestore();
    await assertFails(
      db.doc('group_membership_count_claims/evt-1').set({ uid: 'erin', delta: 1 }),
    );
  });
});
