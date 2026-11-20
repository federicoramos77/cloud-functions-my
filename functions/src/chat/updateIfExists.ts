const GRPC_NOT_FOUND = 5;

// For writes that must never recreate a doc a data delete (or the client
// collecting its reply) removed mid-turn. Resolves false when it is gone.
export async function updateIfExists(
  ref: FirebaseFirestore.DocumentReference,
  data: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>
): Promise<boolean> {
  try {
    await ref.update(data);
    return true;
  } catch (err) {
    if ((err as {code?: unknown} | null)?.code === GRPC_NOT_FOUND) return false;
    throw err;
  }
}
