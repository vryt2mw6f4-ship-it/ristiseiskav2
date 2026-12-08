const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const suits = ['C', 'D', 'H', 'S'];
const symbols = { C: '♣', D: '♦', H: '♥', S: '♠' };

const label = c =>
    `${({1:'A',11:'J',12:'Q',13:'K'})[c.value] || c.value}${symbols[c.suit]}`;

function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function moves(cards, t) {
    if (!t.C.includes(7)) {
        return cards.filter(c => c.suit === 'C' && c.value === 7);
    }

    return cards.filter(({ suit, value: v }) => {
        const p = t[suit];

        if (p.includes(v)) return false;
        if (v === 7) return true;
        if (!p.includes(7)) return false;
        if (v === 6) return true;
        if (v === 8) return p.includes(6);

        return p.includes(6) && p.includes(8) &&
            (v === Math.min(...p) - 1 ||
             v === Math.max(...p) + 1);
    });
}

function target(r) {
    for (let i = 1; i < r.players.length; i++) {
        const p = r.players[
            (r.turn - i + r.players.length) % r.players.length
        ];

        if (p.cards.length > 1) return p;
    }
    return null;
}

const log = (r, msg) => io.to(r.code).emit('log', msg);

function state(r) {
    for (const p of r.players) {
        if (!p.id) continue;

        const active = r.players[r.turn];
        const mine = active === p && !r.over;
        const valid = mine ? moves(p.cards, r.table) : [];

        io.to(p.id).emit('state', {
            table: r.table,
            players: r.players.map(x => ({
                name: x.name,
                count: x.cards.length,
                bot: x.bot,
                ready: r.ready.has(x.id)
            })),
            me: r.players.indexOf(p),
            turn: r.turn,
            cards: p.cards,
            valid,
            bonus: r.bonus,
            first: r.first.has(p),
            action: mine
                ? (
                    r.bonus ? 'end' :
                    valid.length ? null :
                    r.first.has(p) || !target(r)
                        ? 'pass' : 'draw'
                )
                : null,
            over: r.over,
            loser: r.loser,
            code: r.code
        });
    }
}

function schedule(r) {
    clearTimeout(r.timer);
    state(r);

    if (!r.over && r.players[r.turn].bot) {
        r.timer = setTimeout(() => {
            if (rooms.get(r.code) !== r || r.over) return;

            const p = r.players[r.turn];
            const v = moves(p.cards, r.table);

            if (v.length) {
                play(r, choose(
                    p, v, r.table,
                    r.players.map(x => x.cards.length)
                ));
            } else if (
                r.bonus || r.first.has(p) || !target(r)
            ) {
                advance(r);
            } else {
                draw(r);
            }
        }, 850);
    }
}

function advance(r) {
    r.first.delete(r.players[r.turn]);
    r.bonus = false;

    const left = r.players.filter(p => p.cards.length);

    if (left.length <= 1) {
        r.over = true;
        r.loser = left[0]?.name || '–';

        log(r, `Peli päättyi. Häviäjä: ${r.loser}`);
        schedule(r);
        return;
    }

    do {
        r.turn = (r.turn + 1) % r.players.length;
    } while (!r.players[r.turn].cards.length);

    schedule(r);
}

function play(r, c) {
    const p = r.players[r.turn];

    if (!moves(p.cards, r.table).some(
        x => x.suit === c.suit && x.value === c.value
    )) return;

    p.cards = p.cards.filter(
        x => x.suit !== c.suit || x.value !== c.value
    );

    r.table[c.suit].push(c.value);

    log(r, `${p.name} pelasi ${label(c)}`);

    if (!p.cards.length) {
        log(r, `${p.name} pääsi korteistaan!`);
        advance(r);
    } else if (c.value === 1 || c.value === 13) {
        r.bonus = true;
        schedule(r);
    } else {
        advance(r);
    }
}

function draw(r) {
    const p = r.players[r.turn];
    const q = target(r);

    if (
        r.bonus ||
        r.first.has(p) ||
        moves(p.cards, r.table).length ||
        !q
    ) return;

    const c = q.cards.splice(
        Math.floor(Math.random() * q.cards.length), 1
    )[0];

    p.cards.push(c);

    log(r, `${p.name} nosti kortin pelaajalta ${q.name}`);

    if (q.id) {
        io.to(q.id).emit(
            'private',
            `${p.name} nosti sinulta ${label(c)}`
        );
    }

    if (p.id) {
        io.to(p.id).emit(
            'private',
            `Nostit kortin ${label(c)}`
        );
    }

    advance(r);
}

// Bottien taktinen päätöksenteko

function choose(p, valid, t, counts) {
    const urgent = counts.some(n => n > 0 && n <= 3);

    return valid.map(c => {
        const own = p.cards.filter(x => x !== c);

        const next = {
            ...t,
            [c.suit]: [...t[c.suit], c.value]
        };

        const before = moves(own, t);
        const after = moves(own, next);

        const unlocked = after.filter(
            x => !before.includes(x)
        ).length;

        const unknown = [];

        for (let v = 1; v <= 13; v++) {
            if (
                !next[c.suit].includes(v) &&
                !own.some(
                    x => x.suit === c.suit && x.value === v
                )
            ) {
                unknown.push({ suit: c.suit, value: v });
            }
        }

        const opened =
            moves(unknown, next).length -
            moves(unknown, t).length;

        let score =
            unlocked * 5 -
            opened * (urgent ? 7 : 3) +
            (c.value === 1 || c.value === 13 ? 8 : 0);

        if ([7, 6, 8].includes(c.value)) {
            score += own.filter(
                x => x.suit === c.suit
            ).length * 1.3;
        }

        score += Math.abs(c.value - 7) * 0.25;

        if (!own.length) score += 1000;

        return {
            c,
            score: score + Math.random() * 0.2
        };

    }).sort((a, b) => b.score - a.score)[0].c;
}

function start(r) {
    clearTimeout(r.timer);

    r.started = true;
    r.over = false;
    r.loser = null;
    r.bonus = false;
    r.ready = new Set();

    r.table = {
        C: [],
        D: [],
        H: [],
        S: []
    };

    r.first = new Set(r.players);
    r.players.forEach(p => p.cards = []);

    const deck = shuffle(
        suits.flatMap(suit =>
            Array.from({ length: 13 }, (_, i) => ({
                suit,
                value: i + 1
            }))
        )
    );

    const offset = Math.floor(
        Math.random() * r.players.length
    );

    deck.forEach((c, i) => {
        r.players[
            (i + offset) % r.players.length
        ].cards.push(c);
    });

    r.turn = r.players.findIndex(
        p => p.cards.some(
            c => c.suit === 'C' && c.value === 7
        )
    );

    io.to(r.code).emit('reset');

    log(r, 'Uusi jako – ensimmäisellä kierroksella ei nosteta.');

    schedule(r);
}

function lobby(r) {
    io.to(r.code).emit('lobby', {
        names: r.players.map(p => p.name),
        humans: r.humans,
        total: r.total,
        code: r.code
    });
}

io.on('connection', s => {
    let room = null;

    const error = m => s.emit('errorMsg', m);

    s.on('join', d => {
        if (
            room ||
            !d ||
            typeof d.code !== 'string' ||
            typeof d.name !== 'string'
        ) return;

        const code = d.code.trim().toUpperCase();
        const name = d.name.trim().slice(0, 24);
        const total = Number(d.total);
        const humans = Number(d.humans);

        if (
            !/^[A-Z0-9_-]{1,24}$/.test(code) ||
            !name ||
            ![3, 4].includes(total) ||
            !Number.isInteger(humans) ||
            humans < 1 ||
            humans > total
        ) {
            return error('Tarkista nimi ja huonekoodi.');
        }

        let r = rooms.get(code);

        if (!r) {
            r = {
                code,
                total,
                humans,
                players: [],
                started: false
            };

            rooms.set(code, r);
        }

        if (r.started || r.players.length >= r.humans) {
            return error('Huone on täynnä tai peli on alkanut.');
        }

        if (r.players.some(p => p.name === name)) {
            return error('Nimi on jo käytössä.');
        }

        room = r;
        s.join(code);

        r.players.push({
            id: s.id,
            name,
            bot: false,
            cards: []
        });

        lobby(r);

        if (r.players.length === r.humans) {
            while (r.players.length < r.total) {
                r.players.push({
                    id: null,
                    name: `Botti ${r.players.length - r.humans + 1}`,
                    bot: true,
                    cards: []
                });
            }

            start(r);
        }
    });

    function active() {
        return room?.started &&
            !room.over &&
            room.players[room.turn]?.id === s.id;
    }

    s.on('play', c => {
        if (
            active() &&
            c &&
            typeof c.suit === 'string' &&
            Number.isInteger(c.value)
        ) {
            play(room, c);
        }
    });

    s.on('action', () => {
        if (!active()) return;

        const r = room;
        const p = r.players[r.turn];

        if (r.bonus) {
            advance(r);
        } else if (!moves(p.cards, r.table).length) {
            if (r.first.has(p) || !target(r)) {
                log(r, `${p.name} ohitti vuoronsa.`);
                advance(r);
            } else {
                draw(r);
            }
        }
    });

    s.on('again', () => {
        if (
            !room?.over ||
            !room.players.some(p => p.id === s.id)
        ) return;

        room.ready.add(s.id);

        if (
            room.players.filter(p => p.id).every(
                p => room.ready.has(p.id)
            )
        ) {
            start(room);
        } else {
            state(room);
        }
    });

    s.on('disconnect', () => {
        const r = room;
        if (!r) return;

        if (!r.started) {
            r.players = r.players.filter(
                p => p.id !== s.id
            );

            if (r.players.length) {
                lobby(r);
            } else {
                rooms.delete(r.code);
            }

            return;
        }

        const p = r.players.find(p => p.id === s.id);

        if (p) {
            p.id = null;
            p.bot = true;
            p.name += ' (botti)';
        }

        if (!r.players.some(p => p.id)) {
            clearTimeout(r.timer);
            rooms.delete(r.code);
            return;
        }

        log(r, 'Yhteys katkesi – botti jatkaa pelaajan puolesta.');

        if (
            r.over &&
            r.players.filter(p => p.id).every(
                p => r.ready.has(p.id)
            )
        ) {
            start(r);
        } else {
            schedule(r);
        }
    });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
    console.log(`Ristiseiska 2.0 käynnissä portissa ${PORT}`);
});
