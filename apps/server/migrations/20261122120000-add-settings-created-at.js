export async function up(db) {
    await db
        .collection("settings")
        .updateMany({ createdAt: { $exists: false } }, [
            { $set: { createdAt: "$updatedAt" } },
        ]);
}

export async function down(db) {
    await db
        .collection("settings")
        .updateMany({}, { $unset: { createdAt: "" } });
}
