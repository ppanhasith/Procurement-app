require('dotenv').config();
const express = require('express');
const path = require('path');
const bcrypt = require('bcrypt');
const session = require('express-session');
const pool = require('./db');
const multer = require('multer');
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, 'public/uploads'),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});

const upload = multer({ storage });

const app = express();
const PORT = process.env.PORT || 3000;

const supportHandle = (process.env.TELEGRAM_SUPPORT_HANDLE || '').trim().replace(/^@/, '');
app.locals.telegramSupportUrl = /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(supportHandle)
    ? 'https://t.me/' + supportHandle
    : null;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));

app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
}));

// Home page
app.get('/', async (req, res) => {
    try {
    const result = await pool.query(
      `SELECT * FROM deals WHERE status = 'open' ORDER BY created_at DESC`
    );
    res.render('home', { user: req.session.user, deals: result.rows });
    } catch (err) {
    console.error(err);
    res.render('home', { user: req.session.user, deals: [] });
    }   
});

// Show signup form
app.get('/signup', (req, res) => {
    res.render('signup', { error: null });
});

// Handle signup form submission
app.post('/signup', async (req, res) => {
    const { name, email, password, telegram_handle } = req.body;

    try {
    const password_hash = await bcrypt.hash(password, 10);

    const result = await pool.query(
        `INSERT INTO users (name, email, password_hash, telegram_handle)
        VALUES ($1, $2, $3, $4) RETURNING id, name, email, is_admin`,
        [name, email, password_hash, telegram_handle?.trim() || null]
    );

    req.session.user = result.rows[0];
    res.redirect('/');
    } catch (err) {
    console.error(err);
    if (err.code === '23505') {
      // Postgres error code for unique constraint violation
        res.render('signup', { error: 'That email is already registered.' });
    } else {
        res.render('signup', { error: 'Something went wrong. Try again.' });
    }
    }
});
app.get('/login', (req, res) => {
    res.render('login', { error: null });
});

app.post('/login', async (req, res) => {
    const { email, password } = req.body;

    try {
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);

        if (result.rows.length === 0) {
            return res.render('login', { error: 'Invalid email or password.' });
        }
        const user = result.rows[0];
        const passwordMatches = await bcrypt.compare(password, user.password_hash);

        if (!passwordMatches) {
            return res.render('login', { error: 'Invalid email or password.' });
        }
        req.session.user = {
            id: user.id,
            name: user.name,
            email: user.email,
            is_admin: user.is_admin,
        };
        res.redirect('/');
    } catch (err) {
        console.error(err);
        res.render('login', { error: 'Something went wrong. Try again.' });
    }
});
app.get('/logout', (req,res) => {
    req.session.destroy(() => {
        res.redirect('/');
    });
});

function requireLogin(req, res, next) {
    if (!req.session.user) {
        return res.redirect('/login');
    }
    next();
}

function requireAdmin(req, res, next) {
    if(!req.session.user || !req.session.user.is_admin) {
        return res.status(403).send('Access denied. Admins only.')
    }
    next();
}

app.get('/deals/new', requireAdmin, (req, res) => {
    res.render('new-deal', { error: null});
});

app.post('/deals/new', requireAdmin, upload.array('images', 6), async (req, res) => {
    const { title, description, source_price, sell_price, deposit_amount, slots_total, estimated_wait_days } = req.body;
    const files = req.files || [];
    const primary_image_url = files.length > 0 ? '/uploads/' + files[0].filename : null;

    try {
        const result = await pool.query(
            `INSERT INTO deals (title, description, source_price, sell_price, deposit_amount, slots_total, slots_remaining, estimated_wait_days, image_url)
            VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8) RETURNING id`,
            [title, description, source_price, sell_price, deposit_amount, slots_total, estimated_wait_days, primary_image_url]
        );
        const dealId = result.rows[0].id;

        for (const file of files) {
            await pool.query(
                'INSERT INTO deal_images (deal_id, image_url) VALUES ($1, $2)',
                [dealId, '/uploads/' + file.filename]
            );
        }

        res.redirect('/');
    } catch (err) {
        console.error(err);
        res.render('new-deal', { error: 'Something went wrong creating the deal.'});
    }
});

app.get('/deals/:id', async (req, res) => {
    try {
        const dealResult = await pool.query('SELECT * FROM deals WHERE id = $1', [req.params.id]);
        if (dealResult.rows.length === 0) {
            return res.status(404).send('Deal not found.');
        }
        const imagesResult = await pool.query('SELECT * FROM deal_images WHERE deal_id = $1 ORDER BY id', [req.params.id]);
        let images = imagesResult.rows;
        if (images.length === 0 && dealResult.rows[0].image_url) {
            images = [{ image_url: dealResult.rows[0].image_url }];
        }
        res.render('deal-detail', { deal: dealResult.rows[0], images, user: req.session.user });
    } catch (err) {
        console.error(err);
        res.status(500).send('Something went wrong.');
    }
});

// Close a deal (soft — keeps order history)
app.post('/deals/:id/close', requireAdmin, async (req, res) => {
    try {
        await pool.query("UPDATE deals SET status = 'closed' WHERE id = $1", [req.params.id]);
        res.redirect('/');
    } catch (err) {
        console.error(err);
        res.status(500).send('Something went wrong closing this deal.');
    }
});

// Delete a deal permanently (hard — also removes its orders via CASCADE)
app.post('/deals/:id/delete', requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM deals WHERE id = $1', [req.params.id]);
        res.redirect('/');
    } catch (err) {
        console.error(err);
        res.status(500).send('Something went wrong deleting this deal.');
    }
});

app.post('/deals/:id/reserve', requireLogin, async (req, res) => {
    const dealId = req.params.id;
    
    try {
        const reservation = await pool.query(
            `WITH reserved_slot AS (
                UPDATE deals SET slots_remaining = slots_remaining - 1
                WHERE id = $1 AND status = 'open' AND slots_remaining > 0
                RETURNING id
            )
            INSERT INTO orders (user_id, deal_id)
            SELECT $2, id FROM reserved_slot`,
            [dealId, req.session.user.id]
        );
        if (!reservation.rowCount) {
            const deal = await pool.query('SELECT status FROM deals WHERE id = $1', [dealId]);
            if (!deal.rowCount) return res.status(404).send('Deal not found.');
            if (deal.rows[0].status !== 'open') return res.status(409).send('This deal is closed.');
            return res.status(409).send('Sorry, this deal is fully booked.');
        }
        res.redirect('/my-orders');
    } catch (err) {
        console.error(err);
        res.status(500).send('Something went wrong reserving this deal.');
    }
});
app.get('/my-orders' , requireLogin, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT orders.*, deals.title, deals.sell_price, deals.deposit_amount, users.telegram_handle
            FROM orders
            JOIN users ON users.id = orders.user_id
            JOIN deals ON orders.deal_id = deals.id
            WHERE orders.user_id = $1
            ORDER BY orders.created_at DESC`,
            [req.session.user.id]
        );
        res.render('my-orders', { orders: result.rows, user: req.session.user });
    } catch(err) {
        console.error(err);
        res.render('my-orders', { orders: [], user: req.session.user });
    }
});
app.get('/admin/orders', requireAdmin, async (req, res) => {
    try {
    const result = await pool.query(
        `SELECT orders.*, users.name AS customer_name, users.email AS customer_email, users.telegram_handle,
            deals.title, deals.sell_price, deals.deposit_amount
        FROM orders
        JOIN users ON orders.user_id = users.id
        JOIN deals ON orders.deal_id = deals.id
        ORDER BY orders.created_at DESC`
    );
    res.render('admin-orders', { orders: result.rows, user: req.session.user });
    } catch (err) {
    console.error(err);
    res.render('admin-orders', { orders: [], user: req.session.user });
    }
});
app.post('/admin/orders/:id/status', requireAdmin, async (req, res) => {
    const { status } = req.body;
    const orderId = req.params.id;

    const validStatuses = ['pending_contact', 'deposit_confirmed', 'ordered', 'shipped', 'customs', 'delivered'];
    if (!validStatuses.includes(status)) {
    return res.status(400).send('Invalid status.');
    }

    try {
    await pool.query(
        'UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2',
        [status, orderId]
    );
    res.redirect('/admin/orders');
    } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong updating the order.');
    }
});
app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
});