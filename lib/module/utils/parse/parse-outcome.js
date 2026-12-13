import { isRecord } from '../primitives/record.js';
export function parseSucceeded(value) {
    // isParseSucceeded 靠 hasOwn('value') 判形状，无值形态也要显式带上 value 键
    return { outcome: 'succeeded', value };
}
export const parseUnresolved = (reason) => ({ outcome: 'unresolved', reason });
export const isParseSucceeded = (value) => isRecord(value) && value.outcome === 'succeeded' && Object.hasOwn(value, 'value');
export const isParseUnresolved = (value) => isRecord(value) && value.outcome === 'unresolved' && typeof value.reason === 'string';
export class ParseUnresolvedSignal extends Error {
    unresolved;
    constructor(unresolved) {
        super(unresolved.reason);
        this.name = 'ParseUnresolvedSignal';
        this.unresolved = unresolved;
    }
}
