import mongoose, { type QueryFilter, type UpdateQuery } from 'mongoose';
import Debug from 'debug';
import { Request, Response } from 'express';
import AuthUtils from '../auth/authUtils.js';

type AnyDoc = Record<string, unknown>;

interface Imodel {
  Schema: { modelName: string };
  findOne: (query: QueryFilter<AnyDoc>) => Promise<AnyDoc | null>;
  findOneAndUpdate: (conditions: QueryFilter<AnyDoc>, update: UpdateQuery<AnyDoc>) => Promise<AnyDoc | null>;
  find: (query: QueryFilter<AnyDoc>) => Promise<AnyDoc[]>;
  findById: (id: string) => Promise<AnyDoc | null>;
  create: (input: AnyDoc) => Promise<AnyDoc>;
  findByIdAndUpdate: (id: string, update: UpdateQuery<AnyDoc>) => Promise<AnyDoc | null>;
  findByIdAndDelete: (id: string) => Promise<AnyDoc | null>;
  findOneAndDelete?: (conditions: QueryFilter<AnyDoc>) => Promise<AnyDoc | null>;
  deleteMany: (query: QueryFilter<AnyDoc>) => Promise<unknown>;
}
const debug = Debug('web-jam-back:lib/controller');
let uRoles:string[] = [];
try {
  uRoles = JSON.parse(process.env.userRoles || /* istanbul ignore next */'{"roles": []}').roles;
// eslint-disable-next-line no-console
} catch (e) { /* istanbul ignore next */ console.log((e as Error).message); }
class Controller {
  model: Imodel;

  authUtils: typeof AuthUtils;

  userRoles: string[];

  constructor(model: Imodel) {
    this.model = model;
    this.authUtils = AuthUtils;
    this.userRoles = uRoles;
  }

  async findOne(req: Request, res: Response): Promise<unknown> {
    let book;
    try {
      book = await this.model.findOne(req.query);
    } catch (e) { return res.status(500).json({ message: (e as Error).message }); }
    if (book === undefined || book === null || book._id === null || book._id === undefined) {
      return res.status(400).json({ message: 'invalid request' });
    }
    return res.status(200).json(book);
  }

  async findOneAndUpdate(req: Request, res: Response): Promise<unknown> {
    let updatedBook;
    try { updatedBook = await this.model.findOneAndUpdate(req.query, req.body); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (updatedBook === null || updatedBook === undefined) return res.status(400).json({ message: 'invalid request' });
    return res.status(200).json(updatedBook);
  }

  protected readFailure(res: Response, e: Error): Response { // eslint-disable-line class-methods-use-this
    return res.status(500).json({ message: e.message });
  }

  async find(req: Request, res: Response): Promise<unknown> {
    let collection;
    try { collection = await this.model.find(req.query); } catch (e) { return this.readFailure(res, e as Error); }
    return res.status(200).json(collection);
  }

  async findById(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Find id is invalid' });
    let doc;
    try { doc = await this.model.findById(req.params.id); } catch (e) { return this.readFailure(res, e as Error); }
    if (!doc) { return res.status(400).json({ message: 'nothing found with id provided' }); }
    if (doc.password !== null && doc.password !== undefined) doc.password = '';
    return res.status(200).json(doc);
  }

  async create(req: Request, res: Response): Promise<unknown> {
    debug('create');
    const { body } = req;
    delete body._id;
    let doc;
    try { doc = await this.model.create(body); } catch (e) { return res.status(500).json({ message: (e as Error).message }); }
    return res.status(201).json(doc);
  }

  async contFBIandU(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    let doc;
    try { doc = await this.model.findByIdAndUpdate(req.params.id, req.body); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (!doc) return res.status(400).json({ message: 'Id Not Found' });
    if (doc.password !== null && doc.password !== undefined) doc.password = '';
    return res.status(200).json(doc);
  }

  findByIdAndUpdate(req: Request<{ id: string }>, res: Response<unknown>): Response<unknown> | Promise<unknown> {
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) { return res.status(400).json({ message: 'Update id is invalid' }); }
    if (req.body.userType && this.userRoles.indexOf(req.body.userType) === -1) { return res.status(400).json({ message: 'userType not valid' }); }
    if (req.body.name === '') { return res.status(400).json({ message: 'Name is required' }); }
    return this.contFBIandU(req, res);
  }

  async findByIdAndDelete(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'id is invalid' });
    let doc;
    try { doc = await this.model.findByIdAndDelete(req.params.id); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (!doc) return res.status(400).json({ message: 'Delete id is invalid' });
    return res.status(200).json({ message: `${this.model.Schema.modelName} was deleted successfully` });
  }

  async deleteMany(req: Request, res: Response): Promise<unknown> {
    try {
      await this.model.deleteMany(req.query);
    } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    return res.status(200).json({ message: `${this.model.Schema.modelName} deleteMany was successful` });
  }

  async deleteAllDocs(): Promise<unknown> {
    debug('deleteAllDocs');
    let result: unknown;
    try { result = await this.model.deleteMany({}); } catch (e) { return Promise.reject(e); }
    return result;
  }

  async createDocs(body: AnyDoc[]): Promise<unknown> {
    let result: unknown;
    try { result = await this.model.create(body as unknown as AnyDoc); } catch (e) { return Promise.reject(e); }
    return result;
  }
}
export default Controller;
