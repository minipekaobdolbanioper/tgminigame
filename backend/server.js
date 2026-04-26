const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { pool, init } = require('./database');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('../frontend'));
app.use('/admin', express.static('../admin'));

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Проверка данных из Telegram
function validateTelegramData(initData) {
  const urlParams = new URLSearchParams(initData);
  const hash = urlParams.get('hash');
  urlParams.delete('hash');
  
  const dataCheckString = Array.from(urlParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calcHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  
  return calcHash === hash;
}

// Получить или создать пользователя
app.post('/api/user', async (req, res) => {
  try {
    const { id, username, first_name } = req.body;
    
    let result = await pool.query('SELECT * FROM users WHERE id = \$1', [id]);
    
    if (result.rows.length === 0) {
      result = await pool.query(
        'INSERT INTO users (id, username, first_name) VALUES (\$1, \$2, \$3) RETURNING *',
        [id, username, first_name]
      );
    }
    
    res.json(result.rows[0]);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// Получить баланс
app.get('/api/balance/:id', async (req, res) => {
  const result = await pool.query('SELECT balance FROM users WHERE id = \$1', [req.params.id]);
  res.json({ balance: parseFloat(result.rows[0]?.balance || 0) });
});

// Сыграть в игру
app.post('/api/play', async (req, res) => {
  try {
    const { userId, game, bet, choice } = req.body;
    
    if (bet < 0.4) return res.status(400).json({ error: 'Минимальная ставка 0.4' });
    
    const userRes = await pool.query('SELECT balance FROM users WHERE id = \$1', [userId]);
    const balance = parseFloat(userRes.rows[0].balance);
    
    if (bet > balance) return res.status(400).json({ error: 'Недостаточно средств' });
    
    let result = { won: false, multiplier: 0, payout: 0, data: {} };
    
    // ИГРЫ
    if (game === 'dice') {
      const roll = Math.floor(Math.random() * 6) + 1;
      result.data.roll = roll;
      if (choice === 'high' && roll >= 4) { result.won = true; result.multiplier = 1.95; }
      else if (choice === 'low' && roll <= 3) { result.won = true; result.multiplier = 1.95; }
    }
    else if (game === 'slots') {
      const symbols = ['🍒','🍋','🍇','🔔','💎','7️⃣'];
      const reels = [
        symbols[Math.floor(Math.random() * symbols.length)],
        symbols[Math.floor(Math.random() * symbols.length)],
        symbols[Math.floor(Math.random() * symbols.length)]
      ];
      result.data.reels = reels;
      if (reels[0] === reels[1] && reels[1] === reels[2]) {
        result.won = true;
        result.multiplier = reels[0] === '7️⃣' ? 50 : reels[0] === '💎' ? 20 : 10;
      } else if (reels[0] === reels[1] || reels[1] === reels[2]) {
        result.won = true;
        result.multiplier = 1.5;
      }
    }
    else if (game === 'mines') {
      // choice = { picked: [индексы], minesCount: 3 }
      const minesCount = choice.minesCount || 3;
      const picked = choice.picked || [];
      const mines = [];
      while (mines.length < minesCount) {
        const m = Math.floor(Math.random() * 25);
        if (!mines.includes(m)) mines.push(m);
      }
      const hitMine = picked.some(p => mines.includes(p));
      result.data.mines = mines;
      if (!hitMine && picked.length > 0) {
        result.won = true;
        const safe = 25 - minesCount;
        result.multiplier = Math.pow(safe / (safe - picked.length + 1), picked.length) * 0.97;
        result.multiplier = Math.round(result.multiplier * 100) / 100;
      }
    }
    else if (game === 'crash') {
      // choice = { cashout: 2.5 }
      const r = Math.random();
      const crashPoint = Math.max(1, (0.97 / (1 - r)));
      result.data.crashPoint = Math.round(crashPoint * 100) / 100;
      if (choice.cashout && choice.cashout < crashPoint) {
        result.won = true;
        result.multiplier = choice.cashout;
      }
    }
    else if (game === 'coinflip') {
      const flip = Math.random() < 0.5 ? 'heads' : 'tails';
      result.data.flip = flip;
      if (choice === flip) { result.won = true; result.multiplier = 1.95; }
    }
    
    result.payout = result.won ? bet * result.multiplier : 0;
    const change = result.payout - bet;
    
    await pool.query(
      `UPDATE users SET 
        balance = balance + \$1,
        total_won = total_won + \$2,
        total_lost = total_lost + \$3,
        games_played = games_played + 1
       WHERE id = \$4`,
      [change, result.won ? result.payout : 0, result.won ? 0 : bet, userId]
    );
    
    await pool.query(
      'INSERT INTO transactions (user_id, amount, type, game, result) VALUES (\$1, \$2, \$3, \$4, \$5)',
      [userId, change, 'game', game, result.won ? 'win' : 'lose']
    );
    
    const newBal = await pool.query('SELECT balance FROM users WHERE id = \$1', [userId]);
    result.newBalance = parseFloat(newBal.rows[0].balance);
    
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// АДМИН ПАНЕЛЬ
app.post('/api/admin/login', (req, res) => {
  if (req.body.password === ADMIN_PASSWORD) res.json({ ok: true });
  else res.status(401).json({ error: 'Неверный пароль' });
});

app.post('/api/admin/users', async (req, res) => {
  if (req.body.password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Доступ запрещён' });
  const result = await pool.query('SELECT * FROM users ORDER BY balance DESC LIMIT 100');
  res.json(result.rows);
});

app.post('/api/admin/give', async (req, res) => {
  if (req.body.password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Доступ запрещён' });
  const { userId, amount } = req.body;
  await pool.query('UPDATE users SET balance = balance + \$1 WHERE id = \$2', [amount, userId]);
  await pool.query(
    'INSERT INTO transactions (user_id, amount, type, game, result) VALUES (\$1, \$2, \$3, \$4, \$5)',
    [userId, amount, 'admin', 'admin', 'gift']
  );
  res.json({ ok: true });
});

app.post('/api/admin/set', async (req, res) => {
  if (req.body.password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Доступ запрещён' });
  const { userId, amount } = req.body;
  await pool.query('UPDATE users SET balance = \$1 WHERE id = \$2', [amount, userId]);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
init().then(() => {
  app.listen(PORT, () => console.log(`🚀 Сервер на порту ${PORT}`));
});
