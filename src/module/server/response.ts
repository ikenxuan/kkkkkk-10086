import type { Response } from 'express'

export const sendNotFound = (res: Response, message = 'Not Found'): void => {
  res.status(404).json({ success: false, code: 404, message, error: message })
}

export const sendUnauthorized = (res: Response, message = 'Unauthorized'): void => {
  res.status(401).json({ success: false, code: 401, message, error: message })
}
