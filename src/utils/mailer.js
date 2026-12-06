'use strict';

const env = require('../config/env');
const logger = require('./logger');

async function sendMail(to, subject, text) {
  if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
    try {
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        auth: {
          user: env.SMTP_USER,
          pass: env.SMTP_PASS
        }
      });

      await transporter.sendMail({
        from: env.SMTP_FROM || env.SMTP_USER,
        to,
        subject,
        text
      });
      logger.info('Email dispatched', { to, subject });
      return true;
    } catch (error) {
      logger.error('Email sending failed', { to, subject, error: error.message });
      return false;
    }
  }

  logger.info('Email skipped (SMTP not configured)', { to, subject });
  return false;
}

module.exports = { sendMail };
