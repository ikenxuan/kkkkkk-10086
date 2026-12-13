export const sendNotFound = (res, message = 'Not Found') => {
    res.status(404).json({ success: false, code: 404, message, error: message });
};
export const sendUnauthorized = (res, message = 'Unauthorized') => {
    res.status(401).json({ success: false, code: 401, message, error: message });
};
