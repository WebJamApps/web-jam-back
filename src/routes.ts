import express, { Express } from 'express';
import user from './model/user/user-router.js';
import adminUser from './model/admin-user/admin-user-router.js';
import book from './model/book/book-router.js';
import inquiry from './model/inquiry/index.js';
import livestream from './model/livestream/index.js';
import song from './model/song/song-router.js';
import asset from './model/asset/asset-router.js';
import setlist from './model/setlist/setlist-router.js';
import gig from './model/gig/gig-router.js';
import subscriber from './model/subscriber/subscriber-router.js';
import adminSubscriber from './model/subscriber/admin-subscriber-router.js';
import promo from './model/promo/promo-router.js';
import venue from './model/venue/venue-router.js';
import template from './model/template/template-router.js';
import outreach from './model/outreach/outreach-router.js';
import facebook from './model/facebook/index.js';
import backup from './model/backup/backup-router.js';
import backupStatus from './model/backup/backup-status-router.js';
import venueMiningSweep from './model/venue-mining-sweep/venue-mining-sweep-router.js';
import openapi from './model/openapi/openapi-router.js';
import ohaf from './model/ohaf/request-router.js';

const router = express.Router();

export default function route(app: Express): void {
  app.use(router);
  router.use('/openapi.json', openapi);
  router.use('/ohaf', ohaf);
  router.use('/user', user);
  router.use('/admin/user', adminUser);
  router.use('/book', book);
  router.use('/song', song);
  router.use('/asset', asset);
  router.use('/setlist', setlist);
  router.use('/gig', gig);
  router.use('/inquiry', inquiry);
  router.use('/livestream', livestream);
  router.use('/subscriber', subscriber);
  router.use('/admin/subscriber', adminSubscriber);
  router.use('/promo', promo);
  router.use('/venue', venue);
  router.use('/template', template);
  router.use('/outreach', outreach);
  router.use('/facebook', facebook);
  router.use('/admin/backup', backup);
  router.use('/backup', backupStatus);
  router.use('/venue-mining/sweep', venueMiningSweep);
}
