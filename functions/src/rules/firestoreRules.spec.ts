/**
 * Regression suite for `firestore.rules`. Run via `npm run test:rules`, which
 * wraps this file with `firebase emulators:exec --only firestore` so the rules
 * file at the repo root is loaded into the emulator before tests run.
 *
 * Naming convention: `*.spec.ts` (not `*.test.ts`) so the default `npm test`
 * glob skips this file — the rules suite has an extra emulator dependency the
 * other unit tests don't need.
 */
import {after, before, beforeEach, describe, test} from "node:test";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";

import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
  assertSucceeds,
  assertFails,
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
  type Firestore,
} from "firebase/firestore";

const RULES_PATH = resolve(__dirname, "../../../firestore.rules");
const OWNER = "alice";
const STRANGER = "mallory";

let env: RulesTestEnvironment;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-rules-spec",
    firestore: {
      rules: readFileSync(RULES_PATH, "utf8"),
      host: "127.0.0.1",
      port: 8080,
    },
  });
});

after(async () => {
  await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
});

/** Returns the Firestore client a real signed-in user would have.
 * The library returns the compat-namespaced Firestore type, but the runtime
 * instance is the same one the modular SDK (`doc`, `setDoc`, …) accepts; the
 * cast is a TS-only bridge. */
function as(uid: string): Firestore {
  return env.authenticatedContext(uid).firestore() as unknown as Firestore;
}

/** Performs a write with Admin (rule-bypassing) auth, mirroring what the
 * Cloud Functions Admin SDK does in production. */
async function admin(
  fn: (db: Firestore) => Promise<unknown>
): Promise<void> {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await fn(ctx.firestore() as unknown as Firestore);
  });
}

describe("users/{uid} — credits doc", () => {
  test("owner creates the doc with credits=1", async () => {
    await assertSucceeds(
      setDoc(doc(as(OWNER), "users", OWNER), {credits: 1})
    );
  });

  test("rejects create with credits above the bound", async () => {
    await assertFails(
      setDoc(doc(as(OWNER), "users", OWNER), {credits: 999_999})
    );
  });

  test("rejects create with credits as a string", async () => {
    await assertFails(
      setDoc(doc(as(OWNER), "users", OWNER), {credits: "1"})
    );
  });

  test("rejects create with an extra key alongside credits", async () => {
    await assertFails(
      setDoc(doc(as(OWNER), "users", OWNER), {credits: 1, admin: true})
    );
  });

  test("stranger cannot create another user's credits doc", async () => {
    await assertFails(
      setDoc(doc(as(STRANGER), "users", OWNER), {credits: 1})
    );
  });

  test("owner decrements credits AFTER server has added lifetime counters", async () => {
    // The pre-patch rule used `hasOnly(['credits'])` on the post-write doc,
    // which started failing the moment the server merged `personasCreated`
    // and `lastPersonaCreatedAt` onto this doc. The patched rule uses
    // diff.affectedKeys, so a credits-only update succeeds even though the
    // resulting document has 3 keys.
    await setDoc(doc(as(OWNER), "users", OWNER), {credits: 1});
    await admin(async (db) => {
      await setDoc(
        doc(db, "users", OWNER),
        {personasCreated: 1, lastPersonaCreatedAt: new Date()},
        {merge: true}
      );
    });
    await assertSucceeds(
      updateDoc(doc(as(OWNER), "users", OWNER), {credits: 0})
    );
  });

  test("owner cannot raise their own credits", async () => {
    await setDoc(doc(as(OWNER), "users", OWNER), {credits: 1});
    await assertFails(
      updateDoc(doc(as(OWNER), "users", OWNER), {credits: 99})
    );
  });

  test("owner cannot smuggle a new key alongside credits", async () => {
    await setDoc(doc(as(OWNER), "users", OWNER), {credits: 1});
    await assertFails(
      updateDoc(doc(as(OWNER), "users", OWNER), {credits: 0, admin: true})
    );
  });

  test("owner cannot delete the user doc", async () => {
    await setDoc(doc(as(OWNER), "users", OWNER), {credits: 1});
    await assertFails(deleteDoc(doc(as(OWNER), "users", OWNER)));
  });
});

describe("users/{uid}/persona/main", () => {
  beforeEach(async () => {
    await admin(async (db) => {
      await setDoc(doc(db, "users", OWNER, "persona", "main"), {
        name: "Sample",
        traits: ["calm"],
      });
    });
  });

  test("owner can read their persona", async () => {
    await assertSucceeds(
      getDoc(doc(as(OWNER), "users", OWNER, "persona", "main"))
    );
  });

  test("stranger cannot read another user's persona", async () => {
    await assertFails(
      getDoc(doc(as(STRANGER), "users", OWNER, "persona", "main"))
    );
  });

  test("owner cannot write to their persona (server-only via callable)", async () => {
    await assertFails(
      updateDoc(doc(as(OWNER), "users", OWNER, "persona", "main"), {
        name: "Tampered",
      })
    );
  });
});

describe("users/{uid}/presence/main", () => {
  test("legitimate iOS write succeeds", async () => {
    await assertSucceeds(
      setDoc(
        doc(as(OWNER), "users", OWNER, "presence", "main"),
        {inForeground: true, updatedAt: serverTimestamp()},
        {merge: true}
      )
    );
  });

  test("rejects the wrong field name (e.g. 'foreground' instead of 'inForeground')", async () => {
    await assertFails(
      setDoc(
        doc(as(OWNER), "users", OWNER, "presence", "main"),
        {foreground: true, updatedAt: serverTimestamp()}
      )
    );
  });

  test("rejects a hardcoded (non-server) timestamp", async () => {
    await assertFails(
      setDoc(
        doc(as(OWNER), "users", OWNER, "presence", "main"),
        {inForeground: true, updatedAt: new Date(0)}
      )
    );
  });

  test("rejects extra keys beyond the schema", async () => {
    await assertFails(
      setDoc(
        doc(as(OWNER), "users", OWNER, "presence", "main"),
        {inForeground: true, updatedAt: serverTimestamp(), spoofed: "yes"}
      )
    );
  });

  test("rejects wrong type for inForeground", async () => {
    await assertFails(
      setDoc(
        doc(as(OWNER), "users", OWNER, "presence", "main"),
        {inForeground: "yes", updatedAt: serverTimestamp()}
      )
    );
  });

  test("stranger cannot write to another user's presence", async () => {
    await assertFails(
      setDoc(
        doc(as(STRANGER), "users", OWNER, "presence", "main"),
        {inForeground: true, updatedAt: serverTimestamp()}
      )
    );
  });

  test("non-fixed doc id ('something-else') is not writable under presence", async () => {
    // The patched rule narrowed presence/{doc} → presence/main; any other
    // doc id falls through to the default-deny.
    await assertFails(
      setDoc(
        doc(as(OWNER), "users", OWNER, "presence", "spoof"),
        {inForeground: true, updatedAt: serverTimestamp()}
      )
    );
  });
});

describe("users/{uid}/chatResponses/{rid}", () => {
  beforeEach(async () => {
    await admin(async (db) => {
      await setDoc(doc(db, "users", OWNER, "chatResponses", "r1"), {
        bubbles: [{text: "hi"}],
      });
    });
  });

  test("owner can read their own chat response", async () => {
    await assertSucceeds(
      getDoc(doc(as(OWNER), "users", OWNER, "chatResponses", "r1"))
    );
  });

  test("owner can delete after consuming", async () => {
    await assertSucceeds(
      deleteDoc(doc(as(OWNER), "users", OWNER, "chatResponses", "r1"))
    );
  });

  test("owner cannot create a chat response directly (server-only)", async () => {
    await assertFails(
      setDoc(doc(as(OWNER), "users", OWNER, "chatResponses", "spoof"), {
        bubbles: [{text: "injected"}],
      })
    );
  });

  test("stranger cannot read another user's chat response", async () => {
    await assertFails(
      getDoc(doc(as(STRANGER), "users", OWNER, "chatResponses", "r1"))
    );
  });
});

describe("server-only subcollections", () => {
  for (const path of ["lifeClock", "proactivePings", "fcmTokens", "premium", "usage"] as const) {
    test(`${path} is read-only by owner, write rejected`, async () => {
      await admin(async (db) => {
        await setDoc(doc(db, "users", OWNER, path, "main"), {ok: true});
      });
      if (path === "premium" || path === "usage") {
        // These are explicitly readable by the owner per the rules.
        await assertSucceeds(
          getDoc(doc(as(OWNER), "users", OWNER, path, "main"))
        );
      } else {
        // lifeClock / proactivePings / fcmTokens fall through to default-deny.
        await assertFails(
          getDoc(doc(as(OWNER), "users", OWNER, path, "main"))
        );
      }
      await assertFails(
        setDoc(doc(as(OWNER), "users", OWNER, path, "main"), {ok: false})
      );
    });
  }
});

describe("unauthenticated", () => {
  test("anonymous (no auth) cannot read any user doc", async () => {
    const anon = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anon, "users", OWNER)));
  });

  test("top-level collection unrelated to users is denied", async () => {
    await assertFails(
      getDoc(doc(as(OWNER), "system", "configuration"))
    );
  });
});

describe("presetPersonas — public catalog", () => {
  test("any signed-in user can read a preset", async () => {
    await admin((db) =>
      setDoc(doc(db, "presetPersonas", "mei-lin"), {displayName: "Mei Lin"})
    );
    await assertSucceeds(getDoc(doc(as(OWNER), "presetPersonas", "mei-lin")));
  });

  test("a different signed-in user can also read it (shared, not per-uid)", async () => {
    await admin((db) =>
      setDoc(doc(db, "presetPersonas", "marcus"), {displayName: "Marcus"})
    );
    await assertSucceeds(getDoc(doc(as(STRANGER), "presetPersonas", "marcus")));
  });

  test("clients cannot write a preset", async () => {
    await assertFails(
      setDoc(doc(as(OWNER), "presetPersonas", "mei-lin"), {displayName: "x"})
    );
  });
});
