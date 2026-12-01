// @ts-check
// Paddle sends subscription events here. Set this URL as the notification destination in Paddle.
import { handle } from '../../../src/handler.js';

export const POST = handle('webhook');
