export async function up(db) {
    const accounts = db.collection("ledgerAccounts");
    const entries = db.collection("ledgerEntries");

    await accounts.createIndex(
        { botId: 1, "owner.type": 1, "owner.id": 1, unit: 1, scope: 1 },
        { unique: true, name: "botId_owner_unit_scope_unique" },
    );
    await entries.createIndex(
        { accountId: 1, sequence: 1 },
        { unique: true, name: "accountId_sequence_unique" },
    );
    await entries.createIndex(
        { botId: 1, "reference.type": 1, "reference.id": 1, type: 1, leg: 1 },
        {
            unique: true,
            name: "botId_reference_type_leg_unique",
            partialFilterExpression: { "reference.type": { $exists: true } },
        },
    );
    await entries.createIndex(
        { accountId: 1, kind: 1, period: 1 },
        {
            unique: true,
            name: "accountId_kind_period_unique",
            partialFilterExpression: { period: { $exists: true } },
        },
    );
    await entries.createIndex(
        { accountId: 1, effectiveAt: 1, _id: 1 },
        { name: "accountId_effectiveAt_id" },
    );
    await entries.createIndex(
        { botId: 1, unit: 1, effectiveAt: 1 },
        { name: "botId_unit_effectiveAt" },
    );
}

export async function down(db) {
    const accounts = db.collection("ledgerAccounts");
    const entries = db.collection("ledgerEntries");

    await entries.dropIndex("botId_unit_effectiveAt");
    await entries.dropIndex("accountId_effectiveAt_id");
    await entries.dropIndex("accountId_kind_period_unique");
    await entries.dropIndex("botId_reference_type_leg_unique");
    await entries.dropIndex("accountId_sequence_unique");
    await accounts.dropIndex("botId_owner_unit_scope_unique");
}
