export function createMessageEventView(event, msg) {
    return Object.create(event, {
        msg: {
            value: msg,
            writable: true,
            enumerable: true,
            configurable: true
        }
    });
}
