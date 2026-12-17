import mongoose from 'mongoose';
import { isArtistSlug } from '../../lib/artist.js';

const options = {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
};

const { Schema } = mongoose;

const bookSchema = new Schema({
  title: { type: String, required: true },
  type: { type: String, required: true },
  author: { type: String, required: false },
  numberPages: { type: Number, required: false },
  dateOfPub: { type: Number, required: false },
  url: { type: String, required: false },
  // isbn is the orderable number from a bookstore
  isbn: { type: String, required: false },
  siteLocation: { type: String, required: false },
  numberOfCopies: { type: Number, required: false },
  access: { type: String, required: false },
  comments: { type: String, required: false },
  checkedOutBy: { type: String, required: false },
  checkedOutByName: { type: String, required: false },
  // page-content docs (e.g. type:'stewardshipPageContent') use this as an
  // admin on/off visibility toggle; absent/false = hidden (CollegeLutheran#707)
  enabled: { type: Boolean, required: false },
  // Artist/tenant slug (#885). Absent on all pre-#885 records (incl. every
  // CollegeLutheran doc), which read as the default (JaMmusic) artist. Slideshow
  // photos and per-artist bio/page-content docs (e.g. type:'bio') carry a slug.
  artist: {
    type: String,
    required: false,
    trim: true,
    lowercase: true,
    validate: {
      validator: (value?: string | null) => value === undefined || value === null || isArtistSlug(value),
      message: 'artist must be a canonical artist slug (2-64 lowercase letters, digits, or hyphens)',
    },
  },
}, options);

export default mongoose.models.Book || mongoose.model('Book', bookSchema);
