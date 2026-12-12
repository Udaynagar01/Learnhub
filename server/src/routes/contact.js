
import { Router } from 'express';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { ContactRequest } from '../models/ContactRequest.js';
import { User } from '../models/User.js';
import { createNotification } from '../models/Notification.js';
import { config } from '../config.js';
import {
  sendContactRequestEmail,
  sendContactAutoReplyEmail,
} from '../services/mailer.js';
import { sendSuccess } from '../utils/apiResponse.js';

const router = Router();

const contactSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(120),
  subject: z.string().trim().min(3).max(140),
  message: z.string().trim().min(10).max(3000),
});

async function currentUserFromHeader(req) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ')
    ? header.slice(7)
    : null;

  if (!token) return null;

  try {
    const decoded = jwt.verify(token, config.jwt.accessSecret);

    return await User.findById(decoded.userId)
      .select('_id name email role isBanned');
  } catch {
    return null;
  }
}

// Background tasks: notifications and emails
async function processContactBackgroundTasks(body, contactRequest, io) {
  // Admin notifications
  try {
    const admins = await User.find({
      role: 'admin',
      isBanned: false,
    }).select('_id');

    await Promise.allSettled(
      admins.map(async (admin) => {
        await createNotification(admin._id, {
          type: 'contact_request',
          title: `New contact request from ${body.name}`,
          body: body.subject,
          link: '/admin',
          meta: {
            contactRequestId: contactRequest._id,
          },
        });

        io?.to(admin._id.toString()).emit('notification:new', {
          type: 'contact_request',
          title: `New contact request from ${body.name}`,
          body: body.subject,
          link: '/admin',
        });
      })
    );
  } catch (error) {
    console.error('Contact notification error:', error.message);
  }

  // Send both emails without blocking the contact API response
  const emailTasks = [
    sendContactRequestEmail({
      to: config.adminEmail,
      name: body.name,
      email: body.email,
      subject: body.subject,
      message: body.message,
      requestId: contactRequest._id.toString(),
    }),

    sendContactAutoReplyEmail({
      to: body.email,
      name: body.name,
      subject: body.subject,
    }),
  ];

  const results = await Promise.allSettled(emailTasks);

  results.forEach((result, index) => {
    const emailType = index === 0 ? 'Admin email' : 'Auto-reply email';

    if (result.status === 'rejected') {
      console.error(`${emailType} failed:`, result.reason);
    } else if (!result.value) {
      console.error(`${emailType} was not sent.`);
    }
  });
}

router.post('/contact', async (req, res, next) => {
  try {
    const body = contactSchema.parse(req.body);

    const user = await currentUserFromHeader(req);

    // Save contact request first
    const contactRequest = await ContactRequest.create({
      ...body,
      userId: user && !user.isBanned ? user._id : undefined,
    });

    // Respond immediately after successful database save
    sendSuccess(
      res,
      {
        id: contactRequest._id,
        status: 'received',
      },
      'Thanks! Your message has been received. We will get back to you soon.',
      201
    );

    // Run notifications and emails in the background
    const io = req.app.get('io');

    processContactBackgroundTasks(body, contactRequest, io)
      .catch((error) => {
        console.error('Contact background task failed:', error);
      });

  } catch (error) {
    if (res.headersSent) {
      console.error('Contact route error after response:', error);
      return;
    }

    next(error);
  }
});

export default router;
