# Persona creation allowance and compatibility

All app versions call `onboardCreatePersona` and share one policy:

- Free users get one successful custom persona per retained Firebase user ID, whether created during onboarding or later.
- Subscribers can create up to ten successful personas per UTC calendar month. The UI says subscribers can create more; it does not advertise unlimited creation or publish the numeric cap.
- Failed and cancelled attempts consume neither allowance. Choosing or deleting a preset does not reset the lifetime counter.

The existing `users/{uid}/premium/state` entitlement determines subscriber access. An active entitlement with a future expiry is accepted; active records with no expiry remain supported for existing app mirrors. This retains the existing entitlement trust model; it does not introduce subscription receipt validation. The entitlement is checked at admission and recorded in the server-only request so expiry during generation does not invalidate an admitted creation.

Completion atomically publishes the persona and updates `personasCreated`, `personaCreationMonth` (`YYYY-MM`, UTC), and `personasCreatedThisMonth`. A free success counts toward the current month after an upgrade. Downgrading does not restore the lifetime free allowance. Requests completing across a month boundary count in their completion month. Existing users without monthly fields begin with zero tracked monthly creations; historical lifetime totals cannot reliably reconstruct monthly usage.

The callable name, authentication, input fields, and success response remain unchanged. Older payloads without `requestID` receive a server-generated ID. New apps supply a request ID for cancellation/recovery. Both reach the same transactional gate; client payload fields cannot choose another policy. There is no V2 endpoint.

Concurrent requests are serialized, expired leases recover, and cancelled/superseded requests cannot publish a late result. Requests already running before this change without an entitlement marker retain the original free-creation completion rule.

Quota rejection happens before paid generation. The current app surfaces `resource-exhausted` immediately. Older binaries that wait for a Firestore job before displaying callable errors may show a delayed error when the new monthly cap is reached; changing that presentation requires an app update. Existing subscriber creation remains available within the shared allowance.

## Verification and rollout

Callable contract tests cover old/new payloads, request ID validation, and authentication without paid generation. Firestore emulator tests cover lifetime consumption, subscriber success/cap, UTC month reset, upgrade/downgrade/expiry, concurrent requests, cancellation, and old in-flight records.

Push compatibility tests exercise an existing `users/{uid}/fcmTokens/main` record without launching or re-registering the client, the original `registerFcmToken` payload and rotation, and ready/chat/proactive delivery through a mocked Messaging transport. Live Activity registration writes a separate request record and cannot replace the ordinary push token. The existing registration endpoint, token document schema, push payloads and Firebase Admin dependency are unchanged. No token invalidation, deletion, or FID migration is part of this fix. These tests do not verify live APNs delivery.

Deploy the updated `onboardCreatePersona` before distributing the corresponding app changes. No additional callable or project-format migration is required for this fix. From the backend repository, after building:

```sh
npm --prefix functions run build
firebase deploy --only functions:onboardCreatePersona
```

Local verification does not deploy production functions.
