export class BugError extends Error {
    code;
    hint;
    constructor(code, message, hint = '') {
        super(message);
        this.name = 'BugError';
        this.code = code;
        this.hint = hint;
    }
}
export function explain(error) {
    if (error instanceof BugError) {
        return error.hint ? `${error.message}｜${error.hint}` : error.message;
    }
    return error instanceof Error ? error.message : String(error);
}
