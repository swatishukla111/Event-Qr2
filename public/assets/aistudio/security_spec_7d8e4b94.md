# Security Specification for SSO Events Firestore Rules

## 1. Data Invariants
1. A `/users/{userId}` document can only be read, created, or updated by the verified user matching `userId` (`request.auth.uid == userId && request.auth.token.email_verified == true`), or an admin.
2. Users cannot list `/users` (PII isolation).
3. Organiser event backups at `/users/{userId}/events/{eventId}` and `/users/{userId}/events/{eventId}/chunks/{chunkId}` can only be read, listed (with `ownerId == request.auth.uid`), created, updated, or deleted by `isOwner(userId)` when the parent document exists and `ownerId` is immutable.
4. Users cannot create or modify `/admins/{userId}` unless they are already an admin, except for the bootstrapped owner email.
5. No unauthenticated client can read or write any Firestore document.
6. `createdAt` is immutable and must equal `request.time` on creation; `lastActiveAt` and backup `updatedAt` must equal `request.time` on write.

## 2. Dirty Dozen Adversarial Payloads
1. Unauthenticated read of `/users/u1` -> `PERMISSION_DENIED`
2. Unverified email (`email_verified: false`) create on `/users/u1` -> `PERMISSION_DENIED`
3. Cross-user read/list of `/users/u2/events` by `u1` -> `PERMISSION_DENIED`
4. Unfiltered list query on `/users/u1/events` without `ownerId == u1` -> `PERMISSION_DENIED`
5. Shadow field injection (`{ uid: 'u1', email: 'a@b.com', lastActiveAt: now, isAdmin: true }`) -> `PERMISSION_DENIED`
6. Spoofed `ownerId` on `/users/u1/events/e1` (`{ ownerId: 'u2', ... }`) -> `PERMISSION_DENIED`
7. Oversized guest chunk (`guests.size() > 250`) -> `PERMISSION_DENIED`
8. Non-admin write to `/admins/u1` -> `PERMISSION_DENIED`
9. Client-forged `updatedAt` timestamp not equal to `request.time` -> `PERMISSION_DENIED`
10. Invalid path variable ID (`users/bad$id`) -> `PERMISSION_DENIED`
11. Modifying immutable `ownerId` on `/users/u1/events/e1` update -> `PERMISSION_DENIED`
12. Deleting `/admins/{uid}` as a non-admin -> `PERMISSION_DENIED`

