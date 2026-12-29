export class TransactionTimeoutError extends Error {
    constructor(
        name: string,
        timeoutMilliseconds: number,
        options?: ErrorOptions,
    ) {
        super(
            `Transaction "${name}" did not commit within ${timeoutMilliseconds}ms`,
            options,
        );
        this.name = "TransactionTimeoutError";
    }
}
