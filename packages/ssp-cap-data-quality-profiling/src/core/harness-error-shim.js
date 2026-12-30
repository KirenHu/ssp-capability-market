export class HarnessError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.code = code || "E_DATA_QUALITY";
    this.name = "HarnessError";
  }
}
