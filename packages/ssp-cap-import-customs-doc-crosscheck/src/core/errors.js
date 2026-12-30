const IMPORT_HUMAN = {
    E_IMPORT_DOC_MISSING: {
        text: '进口单证集缺单证，或单证内容读不了',
        next: 'JSON 里放齐 invoice、packing_list、bill_of_lading、customs_declaration 四份单证再试',
    },
    E_IMPORT_FIELD_MISMATCH: {
        text: '单证之间的字段对不上（strict 模式下才会中断）',
        next: '先看 import_check 的逐字段表，改单后再用 strict=true 复跑',
    },
    E_IMPORT_PATH_INVALID: {
        text: '单证集路径或导出文件名不可用',
        next: '传一个存在的 JSON 文件；导出时只传 [A-Za-z0-9._-] 组成的文件名',
    },
};
/** `one plain sentence（E_CODE）｜下一步：one action｜细节：detail` — what the end user sees. */
export function importErrorMessage(code, detail) {
    const human = IMPORT_HUMAN[code];
    return `${human.text}（${code}）｜下一步：${human.next}${detail ? `｜细节：${detail}` : ''}`;
}
export class ImportCustomsError extends Error {
    code;
    constructor(code, detail) {
        super(importErrorMessage(code, detail));
        this.name = 'ImportCustomsError';
        this.code = code;
    }
}
