import asyncio
import hashlib
import math
import os
import random
import re
import time
from typing import Dict, List

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

app = FastAPI(title="Party Dash 2D Lobby, Bots & Podium")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
os.makedirs(STATIC_DIR, exist_ok=True)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

ROUND_DURATION = 150.0
STAGE_LOADING_DURATION = 10.0
STAGE_LOADING_MAX_WAIT = 15.0
COUNTDOWN_DURATION = 3.0
TICK_RATE = 20
DT = 1.0 / TICK_RATE
MAX_PARTICIPANTS = 30
MAX_BOTS = 30
MAX_ENTITIES = MAX_PARTICIPANTS
MIN_ONLINE_PLAYERS = 1

# Ukuran map yang benar-benar berbeda untuk tiap stage
STAGE_WORLDS = {
    1: {"width": 4200, "height": 760, "startPos": 150, "finishPos": 3960, "trackMin": 115, "trackMax": 645},
    2: {"width": 1900, "height": 820, "startPos": 180, "finishPos": 1720, "trackMin": 100, "trackMax": 720},
    3: {"width": 1500, "height": 800, "startPos": 750, "finishPos": 750, "trackMin": 110, "trackMax": 710},
    4: {"width": 1000, "height": 1000, "startPos": 500, "finishPos": 500, "trackMin": 60, "trackMax": 940},
}

WORLD = STAGE_WORLDS[1]

def get_world(mode_index: int) -> dict:
    return STAGE_WORLDS.get(int(mode_index or 1), STAGE_WORLDS[1])

# Checkpoint setelah rintangan 2, 3, dan 4 pada Stage 1
STAGE1_CHECKPOINTS = [
    {"id": "cp1", "x": 1680.0, "label": "CP 1 (Setelah Tembok Menjepit)"},
    {"id": "cp2", "x": 2360.0, "label": "CP 2 (Setelah Jembatan Kecil)"},
    {"id": "cp3", "x": 3180.0, "label": "CP 3 (Setelah Tanjakan Batu)"},
]

# Jembatan kecil (rintangan 3)
STAGE1_BRIDGE = {
    "xStart": 1740.0,
    "xEnd": 2280.0,
    "yMin": 275.0,
    "yMax": 485.0,
}

# Tanjakan dengan batu jatuh (rintangan 4)
STAGE1_SLOPE = {
    "xStart": 2420.0,
    "xEnd": 3120.0,
}

# Lantai berputar dengan rintangan tiang-tiang (rintangan 5)
STAGE1_TURNTABLE = {
    "x": 3560.0,
    "y": 380.0,
    "radius": 255.0,
    "speed": 0.95,
}

# Arena Stage 4: lingkaran ber-platform (5 platform/ring) tepat di tengah map 1000x1000
STAGE4_ARENA = {
    "cx": 500.0,
    "cy": 500.0,
    "maxRadius": 380.0,
    "minRadius": 76.0,
    "totalRings": 5,
    "collapseInterval": 5.0,
}

# Batas kartu Stage 3 tepat di tengah map 1500x800
CARD_AREA_BOUNDS = {
    "minX": 202.0,
    "maxX": 1298.0,
    "minY": 238.0,
    "maxY": 657.0,
}

ICONS = [
    "AWAN",
    "PETIR",
    "HUJAN",
    "BUNGA",
    "LEBAH",
    "DAUN",
    "MATAHARI",
    "BULAN",
    "BINTANG",
]

PALETTE = [
    {"body": "#FF595E", "accent": "#FFCA3A", "hat": "crown"},
    {"body": "#1982C4", "accent": "#8AC926", "hat": "cap"},
    {"body": "#6A4C93", "accent": "#FF924C", "hat": "antenna"},
    {"body": "#FF924C", "accent": "#FFFFFF", "hat": "ears"},
    {"body": "#00BBF9", "accent": "#FEE440", "hat": "visor"},
    {"body": "#F15BB5", "accent": "#00F5D4", "hat": "bow"},
    {"body": "#8AC926", "accent": "#FF595E", "hat": "sprout"},
    {"body": "#FFCA3A", "accent": "#1982C4", "hat": "headphones"},
]

BOT_NAMES = [
    "BudiBot", "Kiko", "Mochi", "Taro", "Neko", "Boba", "Piko", "Zuzu", "Koko", "Lulu",
    "Milo", "Chiko", "Pipi", "Dodo", "Riri", "Nana", "Yoyo", "Gigi", "Mimi", "Bubu",
    "Kuri", "Sora", "Hana", "Ren", "Kai", "Lio", "Tobi", "Momo", "Pochi", "Kuma",
]

CARD_PREVIEW_DURATION = 20.0
CARD_SEARCH_DURATION = 10.0


def empty_input() -> dict:
    return {
        "up": False,
        "down": False,
        "left": False,
        "right": False,
        "jump": False,
        "dash": False,
        "punch": False,
    }


def is_hidden_after_finish(r: "GameRoom", ent: dict) -> bool:
    return r.mode_index == 1 and bool(ent.get("finished"))


def make_random_ball(ball_id: str) -> dict:
    w2 = get_world(2)
    return {
        "id": ball_id,
        "x": random.uniform(260.0, 1280.0),
        "y": random.uniform(w2["trackMin"] + 55.0, w2["trackMax"] - 55.0),
        "vx": random.uniform(-120.0, 120.0),
        "vy": random.uniform(-120.0, 120.0),
        "r": 16.0,
        "holderId": None,
        "lastThrowerId": None,
        "thrown": False,
        "pickupCooldown": 0.0,
        "scored": False,
    }


def clamp_to_card_area(ent: dict) -> None:
    rad = float(ent.get("radius", 20.0))
    min_x = CARD_AREA_BOUNDS["minX"] + rad
    max_x = CARD_AREA_BOUNDS["maxX"] - rad
    min_y = CARD_AREA_BOUNDS["minY"] + rad
    max_y = CARD_AREA_BOUNDS["maxY"] - rad

    if ent["x"] < min_x:
        ent["x"] = min_x
        if ent["vx"] < 0:
            ent["vx"] = 0.0
        if ent["knockVx"] < 0:
            ent["knockVx"] = 0.0
    elif ent["x"] > max_x:
        ent["x"] = max_x
        if ent["vx"] > 0:
            ent["vx"] = 0.0
        if ent["knockVx"] > 0:
            ent["knockVx"] = 0.0

    if ent["y"] < min_y:
        ent["y"] = min_y
        if ent["vy"] < 0:
            ent["vy"] = 0.0
        if ent["knockVy"] < 0:
            ent["knockVy"] = 0.0
    elif ent["y"] > max_y:
        ent["y"] = max_y
        if ent["vy"] > 0:
            ent["vy"] = 0.0
        if ent["knockVy"] > 0:
            ent["knockVy"] = 0.0


def get_stage4_current_radius(r: "GameRoom") -> float:
    rings_fallen = min(
        STAGE4_ARENA["totalRings"] - 1,
        max(0, int(r.stage4_elapsed // STAGE4_ARENA["collapseInterval"])),
    )
    active_rings = STAGE4_ARENA["totalRings"] - rings_fallen
    ratio = active_rings / STAGE4_ARENA["totalRings"]
    return max(STAGE4_ARENA["minRadius"], STAGE4_ARENA["maxRadius"] * ratio)


def parse_requested_admin(msg: dict, raw_name: str) -> bool:
    if bool(msg.get("forcePlayer", False)):
        return False
    if "joinAsAdmin" in msg:
        return bool(msg.get("joinAsAdmin"))
    if "isAdmin" in msg or "isObserver" in msg:
        return bool(msg.get("isAdmin", False)) or bool(msg.get("isObserver", False))
    return raw_name.strip().lower().startswith("admin")


def build_style_key(name: str, session_key: str = "", fallback_id: str = "") -> str:
    clean_session = re.sub(r"[^A-Za-z0-9_-]", "", str(session_key or ""))[:32]
    clean_name = re.sub(r"\s+", " ", str(name or "")).strip().lower()
    if clean_session:
        return f"sess:{clean_session}"
    if clean_name:
        digest = hashlib.sha256(clean_name.encode("utf-8")).hexdigest()[:12]
        return f"name:{digest}"
    return f"id:{fallback_id}"


class GameRoom:
    def __init__(
        self,
        room_code: str,
        room_name: str,
        is_bot_mode: bool = False,
        host_id: str | None = None,
        desired_bot_count: int = 0,
    ) -> None:
        self.room_code = room_code
        self.room_name = room_name
        self.is_bot_mode = is_bot_mode
        self.host_id: str | None = host_id
        self.desired_bot_count: int = max(0, min(MAX_BOTS, MAX_PARTICIPANTS, int(desired_bot_count)))
        self.clients: Dict[str, WebSocket] = {}
        self.players: Dict[str, dict] = {}
        self.player_styles: Dict[str, dict] = {}
        self.style_cursor: int = 0
        self.bots: List[dict] = []
        self.pending_fx: List[dict] = []
        self.just_eliminated_ids: List[str] = []
        self.empty_since: float | None = None

        self.phase = "STAGE_LOADING" if is_bot_mode else "LOBBY"
        self.timer = STAGE_LOADING_DURATION if is_bot_mode else 0.0
        self.loading_elapsed: float = 0.0
        self.loading_session_key: str = ""
        self.loading_ready_ids: set[str] = set()

        self.mode_index = 1
        self.round_number = 1
        self.winner_name = None
        self.standings: List[dict] = []
        self.stay_on_podium = False

        self.sweepers: List[dict] = []
        self.squeeze_walls: List[dict] = []
        self.falling_boulders: List[dict] = []
        self.boulder_spawn_timer: float = 0.0
        self.turntable_angle: float = 0.0
        self.turntable_pillars: List[dict] = []

        self.balls: List[dict] = []
        self.basket = {"x": 1560.0, "y": 410.0, "r": 76.0}

        self.panels: List[dict] = []
        self.target_icon: str = ""
        self.card_round: int = 0
        self.max_card_rounds: int = 5
        self.card_phase: str = "SHUFFLE"
        self.card_timer: float = CARD_PREVIEW_DURATION
        self.tv_big = {"x": 510.0, "y": 112.0, "w": 480.0, "h": 92.0}
        self.card_bounds = CARD_AREA_BOUNDS

        self.shrink_margin = 0.0
        self.stage4_elapsed = 0.0

    def get_active_human_players(self) -> List[dict]:
        return [
            p
            for p in self.players.values()
            if not p.get("isObserver") and not p.get("isAdmin")
        ]

    def get_or_assign_style(self, style_key: str, is_admin: bool = False) -> dict:
        if is_admin:
            return {"body": "#FFD166", "accent": "#1D2D44", "hat": "crown"}

        if style_key not in self.player_styles:
            used_bodies = {
                st.get("body")
                for key, st in self.player_styles.items()
                if not key.startswith("bot_")
            }
            chosen = None
            for offset in range(len(PALETTE)):
                cand = PALETTE[(self.style_cursor + offset) % len(PALETTE)]
                if cand["body"] not in used_bodies:
                    chosen = cand
                    break
            if chosen is None:
                chosen = PALETTE[self.style_cursor % len(PALETTE)]
            self.style_cursor = (self.style_cursor + 1) % len(PALETTE)
            self.player_styles[style_key] = {
                "body": chosen["body"],
                "accent": chosen["accent"],
                "hat": chosen["hat"],
            }
        return dict(self.player_styles[style_key])

    def set_desired_bot_count(self, raw_count: int, carry_scores: bool = False) -> int:
        human_cnt = len(self.get_active_human_players())
        max_bots = max(0, min(MAX_BOTS, MAX_PARTICIPANTS - human_cnt))
        clamped = max(0, min(max_bots, int(raw_count)))
        self.desired_bot_count = clamped
        self.sync_bots(carry_scores=carry_scores)
        return self.desired_bot_count

    def sync_bots(self, carry_scores: bool = True) -> None:
        human_cnt = len(self.get_active_human_players())
        max_bots = max(0, min(MAX_BOTS, MAX_PARTICIPANTS - human_cnt))
        target_bots = max(0, min(max_bots, int(self.desired_bot_count)))
        self.desired_bot_count = target_bots

        prev_map = {b["id"]: b for b in self.bots}
        new_bots: List[dict] = []
        for i in range(target_bots):
            bot_id = f"bot_{i}"
            bot_idx = human_cnt + i
            prev = prev_map.get(bot_id, {})
            ent = self.make_entity(
                bot_id,
                BOT_NAMES[i % len(BOT_NAMES)],
                True,
                False,
                bot_idx,
                prev_score=prev.get("score", 0) if carry_scores else 0,
                prev_eliminated=bool(prev.get("eliminated", False)) if carry_scores else False,
                is_observer=False,
                style_key=f"bot_slot:{i}",
            )
            new_bots.append(ent)
        self.bots = new_bots

    def make_unique_player_name(
        self,
        desired_name: str,
        exclude_id: str | None = None,
        is_admin: bool = False,
    ) -> tuple[str, bool]:
        if is_admin:
            base = (desired_name or "Admin").strip()[:14] or "Admin"
        else:
            base = (desired_name or "Player").strip()[:14] or "Player"

        existing = {
            str(p.get("name", "")).strip().lower()
            for pid, p in self.players.items()
            if pid != exclude_id
        }
        if base.lower() not in existing:
            return base, False

        counter = 2
        while counter < 999:
            suffix = f"_{counter}"
            trimmed = base[: max(1, 14 - len(suffix))]
            candidate = f"{trimmed}{suffix}"
            if candidate.lower() not in existing:
                return candidate, True
            counter += 1

        fallback = f"{base[:10]}_{random.randint(100, 999)}"
        return fallback[:14], True

    def emit_fx(self, fx_type: str, x: float, y: float, color: str) -> None:
        self.pending_fx.append(
            {
                "type": fx_type,
                "x": round(x, 1),
                "y": round(y, 1),
                "color": color,
            }
        )

    def mode_name(self) -> str:
        if self.mode_index == 3:
            return f"RONDE 3: KARTU ({min(max(self.card_round, 1), self.max_card_rounds)}/{self.max_card_rounds})"
        return {
            1: "RONDE 1: LINTASAN RINTANGAN",
            2: "RONDE 2: KUMPULKAN BOLA",
            3: "RONDE 3: KARTU",
            4: "RONDE 4: PLATFORM LINGKARAN",
        }.get(self.mode_index, "RONDE 1: LINTASAN RINTANGAN")

    def deal_card_round(self, round_num: int) -> None:
        self.card_round = round_num
        self.card_phase = "SHUFFLE"
        self.card_timer = CARD_PREVIEW_DURATION

        chosen_icons = random.sample(ICONS, 6)
        self.target_icon = random.choice(chosen_icons)

        pair_icons = chosen_icons + chosen_icons
        random.shuffle(pair_icons)

        w3 = get_world(3)
        center_x = w3["width"] * 0.5
        cols, rows = 4, 3
        pw, ph = 250.0, 125.0
        gap_x, gap_y = 32.0, 22.0
        total_w = cols * pw + (cols - 1) * gap_x
        total_h = rows * ph + (rows - 1) * gap_y
        start_x = center_x - total_w * 0.5
        start_y = 238.0

        self.card_bounds = {
            "minX": round(start_x, 1),
            "maxX": round(start_x + total_w, 1),
            "minY": round(start_y, 1),
            "maxY": round(start_y + total_h, 1),
        }

        slots = []
        for r in range(rows):
            for c in range(cols):
                slots.append(
                    (
                        start_x + c * (pw + gap_x),
                        start_y + r * (ph + gap_y),
                    )
                )

        self.panels = []
        for idx, ic in enumerate(pair_icons):
            px, py = slots[idx]
            self.panels.append(
                {
                    "id": f"card_{round_num}_{idx}",
                    "x": round(px, 1),
                    "y": round(py, 1),
                    "w": pw,
                    "h": ph,
                    "icon": ic,
                    "flipped": False,
                    "isMatch": (ic == self.target_icon),
                }
            )

    def start_card_search_phase(self) -> None:
        self.card_phase = "SEARCH_5S"
        self.card_timer = CARD_SEARCH_DURATION
        for pn in self.panels:
            pn["flipped"] = True

    def resolve_card_round_elimination(self, all_entities: List[dict]) -> None:
        matching_panels = [pn for pn in self.panels if pn["icon"] == self.target_icon]
        for ent in all_entities:
            if ent["eliminated"] or ent.get("isObserver") or ent.get("isAdmin"):
                continue
            on_matching = False
            for pn in matching_panels:
                pad = 12.0
                if (pn["x"] - pad) <= ent["x"] <= (pn["x"] + pn["w"] + pad) and (
                    pn["y"] - pad
                ) <= ent["y"] <= (pn["y"] + pn["h"] + pad):
                    on_matching = True
                    break
            if on_matching:
                ent["score"] += 150
                self.emit_fx("finish", ent["x"], ent["y"], "#8AC926")
            else:
                eliminate_entity(self, ent, None)

    def spawn_slope_boulder(self) -> None:
        w1 = get_world(1)
        y_top = w1["trackMin"] + 42.0
        y_bot = w1["trackMax"] - 42.0
        lane_y = random.uniform(y_top, y_bot)
        spread_vy = random.uniform(-125.0, 125.0)
        speed_x = random.uniform(-255.0, -145.0)
        self.falling_boulders.append(
            {
                "id": f"boulder_{random.randint(1000, 9999)}",
                "x": STAGE1_SLOPE["xEnd"] - random.uniform(20.0, 120.0),
                "y": lane_y,
                "vx": speed_x,
                "vy": spread_vy,
                "r": random.uniform(16.0, 21.0),
                "angle": random.uniform(0.0, math.tau),
                "spinSpeed": random.uniform(-6.5, 6.5),
            }
        )

    def setup_round_arena(self, total_participants: int) -> None:
        self.sweepers = []
        self.squeeze_walls = []
        self.falling_boulders = []
        self.boulder_spawn_timer = 0.0
        self.turntable_angle = 0.0
        self.turntable_pillars = []
        self.balls = []
        self.panels = []
        self.target_icon = ""
        self.card_round = 0
        self.card_phase = "SHUFFLE"
        self.card_timer = CARD_PREVIEW_DURATION
        self.shrink_margin = 0.0
        self.stage4_elapsed = 0.0
        self.winner_name = None
        self.standings = []
        self.stay_on_podium = False

        if self.mode_index == 1:
            self.sweepers = [
                {"id": "sw1", "x": 460, "y": 250, "length": 130, "thickness": 18, "angle": 0.0, "speed": 2.3, "color": "#FF477E"},
                {"id": "sw2", "x": 460, "y": 510, "length": 130, "thickness": 18, "angle": 1.4, "speed": -2.3, "color": "#FF477E"},
                {"id": "sw3", "x": 820, "y": 380, "length": 185, "thickness": 20, "angle": 0.5, "speed": 2.7, "color": "#FF9F1C"},
            ]

            self.squeeze_walls = [
                {
                    "id": "sq1",
                    "cx": 1240.0,
                    "cy": 380.0,
                    "width": 34.0,
                    "baseGap": 145.0,
                    "currentGap": 145.0,
                    "phase": 0.0,
                    "speed": 2.4,
                },
                {
                    "id": "sq2",
                    "cx": 1490.0,
                    "cy": 380.0,
                    "width": 34.0,
                    "baseGap": 135.0,
                    "currentGap": 135.0,
                    "phase": 1.8,
                    "speed": 2.8,
                },
            ]

            for _ in range(4):
                self.spawn_slope_boulder()

            pillar_rings = [
                (82.0, 4, 0.0),
                (176.0, 6, 0.5),
            ]
            p_idx = 0
            for ring_dist, count_in_ring, phase_offset in pillar_rings:
                for k in range(count_in_ring):
                    ang = phase_offset + (2.0 * math.pi * k) / count_in_ring
                    self.turntable_pillars.append(
                        {
                            "id": f"pillar_{p_idx}",
                            "baseAngle": ang,
                            "dist": ring_dist,
                            "r": 16.0 if ring_dist > 140 else 18.0,
                            "x": STAGE1_TURNTABLE["x"] + math.cos(ang) * ring_dist,
                            "y": STAGE1_TURNTABLE["y"] + math.sin(ang) * ring_dist,
                        }
                    )
                    p_idx += 1

        elif self.mode_index == 2:
            self.basket = {"x": 1560.0, "y": 410.0, "r": 76.0}
            ball_count = max(4, min(10, total_participants // 2))
            for i in range(ball_count):
                self.balls.append(make_random_ball(f"ball_{i}"))

        elif self.mode_index == 3:
            self.deal_card_round(1)

    def make_entity(
        self,
        ent_id: str,
        name: str,
        is_bot: bool,
        is_admin: bool,
        idx: int,
        prev_score: int = 0,
        prev_eliminated: bool = False,
        is_observer: bool = False,
        style_key: str | None = None,
    ) -> dict:
        w = get_world(self.mode_index)
        resolved_key = style_key or build_style_key(name, fallback_id=ent_id)
        style = self.get_or_assign_style(resolved_key, is_admin=is_admin)
        lane_y = w["trackMin"] + 55.0 + ((idx * 50) % max(100, w["trackMax"] - w["trackMin"] - 110))
        start_x = float(w["startPos"] + (idx % 4) * 28)

        if self.mode_index == 4:
            ang = (2.0 * math.pi * idx) / max(1, MAX_PARTICIPANTS)
            rad_spawn = 120.0 + (idx % 3) * 65.0
            start_x = STAGE4_ARENA["cx"] + math.cos(ang) * rad_spawn
            lane_y = STAGE4_ARENA["cy"] + math.sin(ang) * rad_spawn
        elif self.mode_index == 3:
            cols_x = [340.0, 610.0, 890.0, 1160.0]
            rows_y = [300.0, 445.0, 590.0]
            start_x = cols_x[idx % len(cols_x)]
            lane_y = rows_y[(idx // len(cols_x)) % len(rows_y)]

        observer_flag = bool(is_observer or is_admin)

        return {
            "id": ent_id,
            "name": name,
            "styleKey": resolved_key,
            "isBot": is_bot,
            "isAdmin": is_admin,
            "isObserver": observer_flag,
            "x": start_x,
            "y": float(lane_y),
            "z": 0.0,
            "vz": 0.0,
            "vx": 0.0,
            "vy": 0.0,
            "knockVx": 0.0,
            "knockVy": 0.0,
            "radius": 20.0,
            "facing": 0.0,
            "checkpointX": float(w["startPos"]),
            "checkpointY": 380.0,
            "checkpointIdx": 0,
            "dashCooldown": 0.0,
            "dashTimer": 0.0,
            "punchCooldown": 0.0,
            "punchAnimTimer": 0.0,
            "slipTimer": 0.0,
            "stunTimer": 0.0,
            "idleTime": 0.0,
            "idleWarning": False,
            "eliminated": True if observer_flag else prev_eliminated,
            "finished": False,
            "score": prev_score,
            "seqIndex": 0,
            "color": style["body"],
            "accent": style["accent"],
            "hat": style["hat"],
            "input": empty_input(),
            "aiSeed": random.uniform(0.0, 100.0),
        }

    def reset_round(self, carry_scores: bool = False) -> None:
        self.mode_index = max(1, min(4, int(self.mode_index or 1)))
        self.round_number = max(1, min(4, int(self.round_number or self.mode_index)))
        self.stay_on_podium = False
        self.just_eliminated_ids = []

        human_ids = list(self.players.keys())

        active_human_participants = 0
        observer_ids = set()
        for idx, pid in enumerate(human_ids):
            old = self.players[pid]
            old_sc = old.get("score", 0) if carry_scores else 0
            old_elim = bool(old.get("eliminated", False)) if carry_scores else False
            is_adm = bool(old.get("isAdmin", False))
            is_obs = bool(old.get("isObserver", False)) or is_adm
            style_key = old.get("styleKey") or build_style_key(old["name"], fallback_id=pid)
            if is_obs:
                observer_ids.add(pid)
            else:
                active_human_participants += 1
            self.players[pid] = self.make_entity(
                pid,
                old["name"],
                False,
                is_adm,
                idx,
                prev_score=old_sc,
                prev_eliminated=old_elim,
                is_observer=is_obs,
                style_key=style_key,
            )

        self.sync_bots(carry_scores=carry_scores)

        total_participants = max(1, active_human_participants + len(self.bots))
        self.setup_round_arena(total_participants)
        self.phase = "STAGE_LOADING"
        self.timer = STAGE_LOADING_DURATION
        self.loading_elapsed = 0.0
        self.loading_ready_ids = set(observer_ids)
        self.loading_session_key = f"{self.room_code}_r{self.round_number}_stage{self.mode_index}"


rooms: Dict[str, GameRoom] = {}


def get_rooms_summary() -> List[dict]:
    return [
        {
            "roomCode": code,
            "roomName": r.room_name,
            "onlinePlayers": len(r.get_active_human_players()),
            "botCount": len(r.bots),
            "playerNames": [p.get("name", "") for p in r.get_active_human_players() if p.get("name")],
            "minPlayers": MIN_ONLINE_PLAYERS,
            "phase": r.phase,
            "roundNumber": r.round_number,
            "modeName": r.mode_name(),
            "isBotMode": r.is_bot_mode,
        }
        for code, r in rooms.items()
        if not r.is_bot_mode
    ]


def point_to_segment_dist(px: float, py: float, x1: float, y1: float, x2: float, y2: float):
    l2 = (x2 - x1) ** 2 + (y2 - y1) ** 2
    if l2 == 0:
        return math.hypot(px - x1, py - y1), x1, y1
    t = ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / l2
    t = max(0.0, min(1.0, t))
    cx = x1 + t * (x2 - x1)
    cy = y1 + t * (y2 - y1)
    return math.hypot(px - cx, py - cy), cx, cy


def respawn_to_checkpoint(r: GameRoom, ent: dict) -> None:
    w1 = get_world(1)
    cp_x = float(ent.get("checkpointX", w1["startPos"]))
    cp_y = float(ent.get("checkpointY", 380.0)) + random.uniform(-24.0, 24.0)
    ent["x"] = cp_x
    ent["y"] = max(w1["trackMin"] + 40.0, min(w1["trackMax"] - 40.0, cp_y))
    ent["z"] = 0.0
    ent["vz"] = 0.0
    ent["vx"] = 0.0
    ent["vy"] = 0.0
    ent["knockVx"] = 0.0
    ent["knockVy"] = 0.0
    ent["slipTimer"] = 0.0
    ent["stunTimer"] = 0.0
    ent["dashTimer"] = 0.0
    ent["facing"] = 0.0
    r.emit_fx("jump", ent["x"], ent["y"], "#00F5D4")


def update_stage1_checkpoints(r: GameRoom, ent: dict) -> None:
    cp_idx = int(ent.get("checkpointIdx", 0))
    for i, cp in enumerate(STAGE1_CHECKPOINTS):
        if i >= cp_idx and ent["x"] >= cp["x"]:
            ent["checkpointIdx"] = i + 1
            ent["checkpointX"] = cp["x"]
            ent["checkpointY"] = 380.0
            ent["score"] += 150
            r.emit_fx("finish", cp["x"], ent["y"], "#00F5D4")


def release_held_balls(r: GameRoom, ent: dict) -> None:
    for b in r.balls:
        if not b.get("scored") and b.get("holderId") == ent["id"]:
            b["holderId"] = None
            b["lastThrowerId"] = None
            b["thrown"] = False
            b["pickupCooldown"] = 0.35
            b["vx"] = random.uniform(-90.0, 90.0)
            b["vy"] = random.uniform(-90.0, 90.0)


def eliminate_entity(r: GameRoom, ent: dict, attacker: dict | None = None) -> None:
    if ent["eliminated"] or ent.get("isObserver") or ent.get("isAdmin"):
        return
    ent["eliminated"] = True
    ent["vx"] = 0.0
    ent["vy"] = 0.0
    ent["knockVx"] = 0.0
    ent["knockVy"] = 0.0
    if ent["id"] not in r.just_eliminated_ids:
        r.just_eliminated_ids.append(ent["id"])
    release_held_balls(r, ent)
    r.emit_fx("fall", ent["x"], ent["y"], ent["color"])
    if attacker and attacker["id"] != ent["id"]:
        attacker["score"] += 100


def throw_held_ball(r: GameRoom, holder: dict, ball: dict) -> None:
    to_basket_dx = r.basket["x"] - holder["x"]
    to_basket_dy = r.basket["y"] - holder["y"]
    basket_dist = math.hypot(to_basket_dx, to_basket_dy)

    if basket_dist < 420.0:
        dx_dir = to_basket_dx / (basket_dist or 1.0)
        dy_dir = to_basket_dy / (basket_dist or 1.0)
        holder["facing"] = math.atan2(dy_dir, dx_dir)
    else:
        dx_dir = math.cos(holder["facing"])
        dy_dir = math.sin(holder["facing"])

    throw_speed = max(560.0, min(820.0, basket_dist * 1.45 + 320.0))
    ball["holderId"] = None
    ball["lastThrowerId"] = holder["id"]
    ball["thrown"] = True
    ball["pickupCooldown"] = 0.35
    ball["x"] = holder["x"] + dx_dir * (holder["radius"] + ball["r"] + 8.0)
    ball["y"] = holder["y"] + dy_dir * (holder["radius"] + ball["r"] + 8.0)
    ball["vx"] = dx_dir * throw_speed
    ball["vy"] = dy_dir * throw_speed
    r.emit_fx("dash", ball["x"], ball["y"], "#FFCA3A")


def apply_punch(r: GameRoom, attacker: dict, all_entities: List[dict]) -> None:
    if (
        attacker["punchCooldown"] > 0.0
        or attacker["eliminated"]
        or attacker.get("isObserver")
        or attacker.get("isAdmin")
    ):
        return
    if is_hidden_after_finish(r, attacker):
        return

    if r.mode_index == 2:
        held_ball = next(
            (b for b in r.balls if not b["scored"] and b.get("holderId") == attacker["id"]),
            None,
        )
        if held_ball:
            attacker["punchCooldown"] = 0.55
            throw_held_ball(r, attacker, held_ball)
            return

    attacker["punchCooldown"] = 0.75
    attacker["punchAnimTimer"] = 0.28
    r.emit_fx(
        "punch",
        attacker["x"] + math.cos(attacker["facing"]) * 24,
        attacker["y"] + math.sin(attacker["facing"]) * 24,
        "#FFCA3A",
    )

    reach = 64.0
    for target in all_entities:
        if (
            target["id"] == attacker["id"]
            or target["eliminated"]
            or target.get("isObserver")
            or target.get("isAdmin")
        ):
            continue
        if is_hidden_after_finish(r, target):
            continue
        if abs(target["z"] - attacker["z"]) > 28.0:
            continue
        dx = target["x"] - attacker["x"]
        dy = target["y"] - attacker["y"]
        dist = math.hypot(dx, dy)
        if dist <= reach + target["radius"]:
            nx = dx / dist if dist > 0 else math.cos(attacker["facing"])
            ny = dy / dist if dist > 0 else math.sin(attacker["facing"])
            target["knockVx"] += nx * 620.0
            target["knockVy"] += ny * 620.0
            target["slipTimer"] = 1.05
            target["stunTimer"] = 0.22

            if r.mode_index == 4:
                attacker["score"] += 100
                cur_rad = get_stage4_current_radius(r)
                tdx = target["x"] - STAGE4_ARENA["cx"]
                tdy = target["y"] - STAGE4_ARENA["cy"]
                tdist = math.hypot(tdx, tdy)
                max_safe = max(10.0, cur_rad - target.get("radius", 20.0) * 0.5)
                if tdist > max_safe and tdist > 0.001:
                    s = max_safe / tdist
                    target["x"] = STAGE4_ARENA["cx"] + tdx * s
                    target["y"] = STAGE4_ARENA["cy"] + tdy * s

            for b in r.balls:
                if not b["scored"] and b.get("holderId") == target["id"]:
                    b["holderId"] = None
                    b["lastThrowerId"] = None
                    b["thrown"] = False
                    b["pickupCooldown"] = 0.45
                    b["x"] = target["x"] + nx * (target["radius"] + b["r"] + 6.0)
                    b["y"] = target["y"] + ny * (target["radius"] + b["r"] + 6.0)
                    b["vx"] = nx * 440.0
                    b["vy"] = ny * 440.0
                    r.emit_fx("jump", b["x"], b["y"], "#FF9F1C")

            r.emit_fx("hit", target["x"], target["y"], "#FFCA3A")


def resolve_soft_entity_bounces(r: GameRoom, all_entities: List[dict]) -> None:
    active = [
        e
        for e in all_entities
        if not e["eliminated"]
        and not e.get("isObserver")
        and not e.get("isAdmin")
        and not is_hidden_after_finish(r, e)
    ]
    n = len(active)
    for i in range(n):
        a = active[i]
        for j in range(i + 1, n):
            b = active[j]
            if abs(a["z"] - b["z"]) > 24.0:
                continue
            dx = b["x"] - a["x"]
            dy = b["y"] - a["y"]
            dist = math.hypot(dx, dy)
            min_dist = a["radius"] + b["radius"]
            if 0.001 < dist < min_dist:
                nx = dx / dist
                ny = dy / dist
                overlap = (min_dist - dist) * 0.5
                a["x"] -= nx * overlap
                a["y"] -= ny * overlap
                a["knockVx"] -= nx * 165.0
                a["knockVy"] -= ny * 165.0
                b["x"] += nx * overlap
                b["y"] += ny * overlap
                b["knockVx"] += nx * 165.0
                b["knockVy"] += ny * 165.0
                if r.mode_index == 3:
                    clamp_to_card_area(a)
                    clamp_to_card_area(b)


def update_bot_ai(r: GameRoom, bot: dict, all_entities: List[dict]) -> None:
    if r.phase != "PLAYING" or bot["eliminated"] or bot["finished"]:
        return

    w = get_world(r.mode_index)
    tx, ty = w["finishPos"] + 30.0, 380.0 + math.sin(time.monotonic() * 2.0 + bot["aiSeed"]) * 90.0

    if r.mode_index == 1:
        if STAGE1_BRIDGE["xStart"] - 40.0 <= bot["x"] <= STAGE1_BRIDGE["xEnd"] + 40.0:
            ty = 380.0 + math.sin(time.monotonic() * 2.2 + bot["aiSeed"]) * 45.0
        for sw in r.sweepers:
            if math.hypot(bot["x"] - sw["x"], bot["y"] - sw["y"]) < sw["length"] + 30.0 and bot["z"] == 0.0:
                if random.random() < 0.14:
                    bot["input"]["jump"] = True
        for bld in r.falling_boulders:
            if abs(bld["x"] - bot["x"]) < 95.0 and abs(bld["y"] - bot["y"]) < 52.0:
                ty = 195.0 if bot["y"] > 380.0 else 565.0

    elif r.mode_index == 2:
        carrying = any(b["holderId"] == bot["id"] for b in r.balls)
        if carrying:
            tx, ty = r.basket["x"], r.basket["y"]
            dist_to_basket = math.hypot(r.basket["x"] - bot["x"], r.basket["y"] - bot["y"])
            if dist_to_basket < 340.0 and bot["punchCooldown"] <= 0.0 and random.random() < 0.25:
                bot["input"]["punch"] = True
        else:
            ball_holders = [
                e
                for e in all_entities
                if e["id"] != bot["id"]
                and not e["eliminated"]
                and not e.get("isObserver")
                and not e.get("isAdmin")
                and any(b["holderId"] == e["id"] for b in r.balls)
            ]
            if ball_holders and random.random() < 0.45:
                target_holder = min(
                    ball_holders, key=lambda e: math.hypot(e["x"] - bot["x"], e["y"] - bot["y"])
                )
                tx, ty = target_holder["x"], target_holder["y"]
                if (
                    math.hypot(target_holder["x"] - bot["x"], target_holder["y"] - bot["y"]) < 62.0
                    and bot["punchCooldown"] <= 0.0
                ):
                    bot["input"]["punch"] = True
            else:
                avail = [b for b in r.balls if not b["scored"] and b["holderId"] is None]
                if avail:
                    nearest = min(avail, key=lambda b: math.hypot(b["x"] - bot["x"], b["y"] - bot["y"]))
                    tx, ty = nearest["x"], nearest["y"]
                else:
                    tx, ty = w["width"] * 0.5, w["height"] * 0.5

    elif r.mode_index == 3:
        if r.card_phase == "SEARCH_5S" and r.target_icon:
            matching = [p for p in r.panels if p["icon"] == r.target_icon]
            if matching:
                pn = min(
                    matching,
                    key=lambda p: math.hypot((p["x"] + p["w"] * 0.5) - bot["x"], (p["y"] + p["h"] * 0.5) - bot["y"]),
                )
                tx = pn["x"] + pn["w"] * 0.5
                ty = pn["y"] + pn["h"] * 0.5
                for other in all_entities:
                    if (
                        other["id"] != bot["id"]
                        and not other["eliminated"]
                        and not other.get("isObserver")
                        and not other.get("isAdmin")
                    ):
                        if (
                            math.hypot(other["x"] - bot["x"], other["y"] - bot["y"]) < 52.0
                            and bot["punchCooldown"] <= 0.0
                            and random.random() < 0.14
                        ):
                            bot["input"]["punch"] = True
        else:
            tx = w["width"] * 0.5 + math.sin(time.monotonic() * 1.5 + bot["aiSeed"]) * 340.0
            ty = 445.0 + math.cos(time.monotonic() * 1.3 + bot["aiSeed"]) * 120.0

    elif r.mode_index == 4:
        cx, cy = STAGE4_ARENA["cx"], STAGE4_ARENA["cy"]
        cur_rad = get_stage4_current_radius(r)
        dist_center = math.hypot(bot["x"] - cx, bot["y"] - cy)
        if dist_center > cur_rad * 0.65:
            tx, ty = cx, cy
        else:
            others = [
                e
                for e in all_entities
                if e["id"] != bot["id"]
                and not e["eliminated"]
                and not e.get("isObserver")
                and not e.get("isAdmin")
            ]
            if others:
                nearest_e = min(others, key=lambda e: math.hypot(e["x"] - bot["x"], e["y"] - bot["y"]))
                tx, ty = nearest_e["x"], nearest_e["y"]
                if (
                    math.hypot(nearest_e["x"] - bot["x"], nearest_e["y"] - bot["y"]) < 58.0
                    and bot["punchCooldown"] <= 0.0
                ):
                    bot["input"]["punch"] = True
            else:
                tx, ty = cx, cy

    dx = tx - bot["x"]
    dy = ty - bot["y"]
    dist = math.hypot(dx, dy) or 1.0
    bot["input"]["right"] = (dx / dist) > 0.18
    bot["input"]["left"] = (dx / dist) < -0.18
    bot["input"]["down"] = (dy / dist) > 0.22
    bot["input"]["up"] = (dy / dist) < -0.22

    if bot["dashCooldown"] <= 0.0 and random.random() < 0.02:
        bot["input"]["dash"] = True


def update_entity(r: GameRoom, ent: dict, all_entities: List[dict]) -> None:
    if ent["eliminated"] or ent.get("isObserver") or ent.get("isAdmin"):
        return

    w = get_world(r.mode_index)

    if is_hidden_after_finish(r, ent):
        ent["vx"] = 0.0
        ent["vy"] = 0.0
        ent["vz"] = 0.0
        ent["z"] = 0.0
        ent["knockVx"] = 0.0
        ent["knockVy"] = 0.0
        ent["slipTimer"] = 0.0
        ent["stunTimer"] = 0.0
        ent["dashTimer"] = 0.0
        ent["punchAnimTimer"] = 0.0
        return

    if r.phase == "STAGE_LOADING":
        ent["input"] = empty_input()
        ent["vx"] = 0.0
        ent["vy"] = 0.0
        ent["vz"] = 0.0
        ent["z"] = 0.0
        ent["knockVx"] = 0.0
        ent["knockVy"] = 0.0
        ent["idleTime"] = 0.0
        ent["idleWarning"] = False
        return

    if ent["isBot"]:
        update_bot_ai(r, ent, all_entities)

    for key in ("dashCooldown", "dashTimer", "punchCooldown", "punchAnimTimer", "slipTimer", "stunTimer"):
        if ent[key] > 0.0:
            ent[key] = max(0.0, ent[key] - DT)

    inp = ent["input"]
    has_input = (
        inp["up"] or inp["down"] or inp["left"] or inp["right"] or inp["jump"] or inp["dash"] or inp["punch"]
    )

    if not ent["isBot"] and r.phase == "PLAYING" and not ent["finished"]:
        if not has_input:
            ent["idleTime"] += DT
            ent["idleWarning"] = ent["idleTime"] >= 5.0
            if ent["idleTime"] >= 10.0:
                eliminate_entity(r, ent, None)
                return
        else:
            ent["idleTime"] = 0.0
            ent["idleWarning"] = False

    move_x = 0.0
    move_y = 0.0
    if ent["stunTimer"] <= 0.0 and r.phase == "PLAYING":
        if inp["left"]:
            move_x -= 1.0
        if inp["right"]:
            move_x += 1.0
        if inp["up"]:
            move_y -= 1.0
        if inp["down"]:
            move_y += 1.0

        length = math.hypot(move_x, move_y)
        if length > 0.0:
            move_x /= length
            move_y /= length
            if ent["slipTimer"] <= 0.0:
                ent["facing"] = math.atan2(move_y, move_x)

        if inp["punch"]:
            apply_punch(r, ent, all_entities)

        if inp["jump"] and ent["z"] == 0.0 and ent["slipTimer"] <= 0.0:
            ent["vz"] = 410.0
            r.emit_fx("jump", ent["x"], ent["y"], "#FFFFFF")

        if inp["dash"] and ent["dashCooldown"] <= 0.0 and ent["slipTimer"] <= 0.0:
            ent["dashCooldown"] = 1.6
            ent["dashTimer"] = 0.22
            dx_dir = move_x if length > 0.0 else math.cos(ent["facing"])
            dy_dir = move_y if length > 0.0 else math.sin(ent["facing"])
            ent["knockVx"] += dx_dir * 560.0
            ent["knockVy"] += dy_dir * 560.0
            r.emit_fx("dash", ent["x"], ent["y"], ent["accent"])

    if ent["isBot"]:
        inp["jump"] = False
        inp["dash"] = False
        inp["punch"] = False

    turntable_vx = 0.0
    turntable_vy = 0.0
    if r.mode_index == 1 and r.phase == "PLAYING" and ent["z"] <= 14.0:
        tdx = ent["x"] - STAGE1_TURNTABLE["x"]
        tdy = ent["y"] - STAGE1_TURNTABLE["y"]
        if math.hypot(tdx, tdy) <= STAGE1_TURNTABLE["radius"]:
            turntable_vx = -tdy * STAGE1_TURNTABLE["speed"] * 0.58
            turntable_vy = tdx * STAGE1_TURNTABLE["speed"] * 0.58

    ctrl_factor = 0.25 if ent["slipTimer"] > 0.0 else 1.0
    max_speed = 285.0
    accel = 420.0 if ent["slipTimer"] > 0.0 else 1800.0
    blend = min(1.0, accel * DT / max_speed)
    ent["vx"] += (move_x * max_speed * ctrl_factor - ent["vx"]) * blend
    ent["vy"] += (move_y * max_speed * ctrl_factor - ent["vy"]) * blend

    decay = (0.35 if ent["slipTimer"] > 0.0 else 0.04) ** DT
    ent["knockVx"] *= decay
    ent["knockVy"] *= decay
    if math.hypot(ent["knockVx"], ent["knockVy"]) < 5.0:
        ent["knockVx"] = 0.0
        ent["knockVy"] = 0.0

    if ent["z"] > 0.0 or ent["vz"] > 0.0:
        ent["z"] += ent["vz"] * DT
        ent["vz"] -= 1250.0 * DT
        if ent["z"] <= 0.0:
            ent["z"] = 0.0
            ent["vz"] = 0.0

    ent["x"] += (ent["vx"] + ent["knockVx"] + turntable_vx) * DT
    ent["y"] += (ent["vy"] + ent["knockVy"] + turntable_vy) * DT
    ent["x"] = max(40.0, min(w["width"] - 40.0, ent["x"]))

    if r.mode_index == 3:
        clamp_to_card_area(ent)

    if r.mode_index == 1 and r.phase == "PLAYING":
        for sw in r.sweepers:
            if ent["z"] > 24.0:
                continue
            cos_a = math.cos(sw["angle"])
            sin_a = math.sin(sw["angle"])
            x1 = sw["x"] - cos_a * sw["length"]
            y1 = sw["y"] - sin_a * sw["length"]
            x2 = sw["x"] + cos_a * sw["length"]
            y2 = sw["y"] + sin_a * sw["length"]
            dist, cx, cy = point_to_segment_dist(ent["x"], ent["y"], x1, y1, x2, y2)
            hit_dist = ent["radius"] + sw["thickness"] * 0.5
            if dist < hit_dist:
                nx = (ent["x"] - cx) / (dist or 1.0)
                ny = (ent["y"] - cy) / (dist or 1.0)
                ent["x"] = cx + nx * (hit_dist + 4.0)
                ent["y"] = cy + ny * (hit_dist + 4.0)
                ent["knockVx"] = nx * 460.0
                ent["knockVy"] = ny * 460.0
                ent["slipTimer"] = 0.75
                ent["stunTimer"] = 0.18
                r.emit_fx("hit", cx, cy, sw["color"])

        for sq in r.squeeze_walls:
            half_w = sq["width"] * 0.5 + ent["radius"]
            if abs(ent["x"] - sq["cx"]) < half_w:
                top_edge = sq["cy"] - sq["currentGap"] * 0.5
                bot_edge = sq["cy"] + sq["currentGap"] * 0.5
                if ent["y"] - ent["radius"] < top_edge:
                    ent["y"] = top_edge + ent["radius"] + 3.0
                    ent["knockVy"] = 320.0
                    ent["slipTimer"] = 0.45
                    r.emit_fx("hit", ent["x"], top_edge, "#FF595E")
                elif ent["y"] + ent["radius"] > bot_edge:
                    ent["y"] = bot_edge - ent["radius"] - 3.0
                    ent["knockVy"] = -320.0
                    ent["slipTimer"] = 0.45
                    r.emit_fx("hit", ent["x"], bot_edge, "#FF595E")

        if STAGE1_BRIDGE["xStart"] <= ent["x"] <= STAGE1_BRIDGE["xEnd"] and ent["z"] == 0.0:
            if ent["y"] < STAGE1_BRIDGE["yMin"] or ent["y"] > STAGE1_BRIDGE["yMax"]:
                respawn_to_checkpoint(r, ent)
                return

        for bld in r.falling_boulders:
            if ent["z"] > 24.0:
                continue
            dist_b = math.hypot(ent["x"] - bld["x"], ent["y"] - bld["y"])
            min_b = ent["radius"] + bld["r"]
            if dist_b < min_b:
                nx = (ent["x"] - bld["x"]) / (dist_b or 1.0)
                ny = (ent["y"] - bld["y"]) / (dist_b or 1.0)
                ent["x"] = bld["x"] + nx * (min_b + 5.0)
                ent["y"] = bld["y"] + ny * (min_b + 5.0)
                ent["knockVx"] = nx * 360.0 - 70.0
                ent["knockVy"] = ny * 360.0
                ent["slipTimer"] = 0.55
                ent["stunTimer"] = 0.14
                r.emit_fx("hit", bld["x"], bld["y"], "#FF9F1C")

        for pil in r.turntable_pillars:
            if ent["z"] > 24.0:
                continue
            dist_p = math.hypot(ent["x"] - pil["x"], ent["y"] - pil["y"])
            min_p = ent["radius"] + pil["r"]
            if dist_p < min_p:
                nx = (ent["x"] - pil["x"]) / (dist_p or 1.0)
                ny = (ent["y"] - pil["y"]) / (dist_p or 1.0)
                ent["x"] = pil["x"] + nx * (min_p + 4.0)
                ent["y"] = pil["y"] + ny * (min_p + 4.0)
                ent["knockVx"] = nx * 380.0
                ent["knockVy"] = ny * 380.0
                ent["slipTimer"] = 0.55
                r.emit_fx("hit", pil["x"], pil["y"], "#00F5D4")

        update_stage1_checkpoints(r, ent)

    if r.mode_index == 2 and r.phase == "PLAYING":
        already_holding = any(b.get("holderId") == ent["id"] for b in r.balls)
        for b in r.balls:
            if b["scored"]:
                continue
            if b.get("pickupCooldown", 0.0) > 0.0:
                continue
            if b["holderId"] is None and not already_holding and not b.get("thrown", False):
                if math.hypot(ent["x"] - b["x"], ent["y"] - b["y"]) < ent["radius"] + b["r"] + 6.0:
                    b["holderId"] = ent["id"]
                    b["lastThrowerId"] = ent["id"]
                    already_holding = True
                    r.emit_fx("jump", b["x"], b["y"], "#FFCA3A")
            elif b["holderId"] == ent["id"]:
                b["x"] = ent["x"] + math.cos(ent["facing"]) * 22.0
                b["y"] = ent["y"] + math.sin(ent["facing"]) * 22.0
                b["vx"] = 0.0
                b["vy"] = 0.0

    if r.mode_index == 4 and r.phase == "PLAYING":
        cur_rad = get_stage4_current_radius(r)
        dx_c = ent["x"] - STAGE4_ARENA["cx"]
        dy_c = ent["y"] - STAGE4_ARENA["cy"]
        dist_from_center = math.hypot(dx_c, dy_c)
        # Hanya eliminasi jika berdiri di luar ring yang sudah hilang/menyusut
        # (jika sedang terpental/knockback, clamp ke pinggir ring aktif agar tidak kedorong keluar)
        if dist_from_center > cur_rad and ent["z"] == 0.0:
            has_knock = (abs(ent.get("knockVx", 0.0)) > 25.0 or abs(ent.get("knockVy", 0.0)) > 25.0)
            if has_knock:
                safe_r = max(10.0, cur_rad - ent.get("radius", 20.0) * 0.5)
                scale = safe_r / max(0.001, dist_from_center)
                ent["x"] = STAGE4_ARENA["cx"] + dx_c * scale
                ent["y"] = STAGE4_ARENA["cy"] + dy_c * scale
                ent["knockVx"] *= 0.25
                ent["knockVy"] *= 0.25
            else:
                r.emit_fx("splash", ent["x"], ent["y"], "#00BBF9")
                eliminate_entity(r, ent, None)
                return

    if r.mode_index in (1, 2):
        if (ent["y"] < w["trackMin"] or ent["y"] > w["trackMax"]) and ent["z"] == 0.0:
            if r.mode_index == 1:
                respawn_to_checkpoint(r, ent)
                return
            ent["y"] = max(w["trackMin"] + 16.0, min(w["trackMax"] - 16.0, ent["y"]))

    if r.mode_index == 1 and r.phase == "PLAYING" and ent["x"] >= w["finishPos"] and not ent["finished"]:
        ent["finished"] = True
        ent["vx"] = 0.0
        ent["vy"] = 0.0
        ent["knockVx"] = 0.0
        ent["knockVy"] = 0.0
        ent["input"] = empty_input()
        ent["score"] += 1000
        r.emit_fx("finish", ent["x"], ent["y"], "#FFCA3A")


def enter_podium(r: GameRoom, all_entities: List[dict]) -> None:
    participants = [e for e in all_entities if not e.get("isObserver") and not e.get("isAdmin")]

    if r.mode_index == 1:
        for e in participants:
            if not e["finished"]:
                e["eliminated"] = True
    elif r.mode_index == 3:
        if r.card_phase == "SEARCH_5S":
            r.resolve_card_round_elimination(participants)
        for e in participants:
            if not e["eliminated"]:
                e["score"] += 500
    elif r.mode_index == 4:
        alive = [e for e in participants if not e["eliminated"]]
        if len(alive) == 1:
            alive[0]["score"] += 1000

    ordered = sorted(
        participants,
        key=lambda e: (-e["score"], bool(e.get("eliminated", False)), e.get("isBot", False)),
    )
    r.standings = [
        {
            "rank": idx + 1,
            "id": e["id"],
            "name": e["name"],
            "score": e["score"],
            "color": e["color"],
            "accent": e["accent"],
            "isBot": e["isBot"],
            "eliminated": bool(e.get("eliminated", False)),
            "survivedToEnd": not bool(e.get("eliminated", False)),
        }
        for idx, e in enumerate(ordered)
    ]
    r.winner_name = ordered[0]["name"] if ordered else "-"
    r.phase = "PODIUM"
    r.stay_on_podium = (r.mode_index == 4 or r.round_number >= 4)
    r.timer = 0.0 if r.stay_on_podium else 7.0


async def broadcast_room(r: GameRoom, base_payload: dict) -> None:
    if not r.clients:
        return
    dead = []
    just_elim_set = set(base_payload.get("justEliminatedIds") or [])
    for cid, ws in r.clients.items():
        p = r.players.get(cid)
        can_see_roster = bool(p and (p.get("isAdmin") or p.get("isObserver")))
        is_self_elim = bool(p and p.get("eliminated", False) and not p.get("isObserver") and not p.get("isAdmin"))
        payload = dict(base_payload)
        payload["showOnlineRoster"] = can_see_roster
        payload["onlinePlayers"] = base_payload["onlinePlayers"] if can_see_roster else []
        payload["myEliminated"] = is_self_elim
        payload["justEliminated"] = cid in just_elim_set
        try:
            await ws.send_json(payload)
        except Exception:
            dead.append(cid)
    for cid in dead:
        r.clients.pop(cid, None)
        r.players.pop(cid, None)
        r.loading_ready_ids.discard(cid)


async def room_loop(r: GameRoom) -> None:
    try:
        while True:
            start_t = time.monotonic()
            r.just_eliminated_ids = []
            human_list = list(r.players.values())
            active_humans = r.get_active_human_players()
            w = get_world(r.mode_index)

            if not r.clients and not r.is_bot_mode:
                if r.empty_since is None:
                    r.empty_since = start_t
                elif start_t - r.empty_since >= 15.0:
                    rooms.pop(r.room_code, None)
                    break
            elif r.is_bot_mode and not r.clients:
                if r.empty_since is None:
                    r.empty_since = start_t
                elif start_t - r.empty_since >= 90.0:
                    rooms.pop(r.room_code, None)
                    break
            else:
                r.empty_since = None

            if not human_list and not r.bots and not r.is_bot_mode:
                r.phase = "LOBBY"
                r.host_id = None
            else:
                if not r.is_bot_mode and human_list and (not r.host_id or r.host_id not in r.players):
                    r.host_id = human_list[0]["id"]

                if r.phase == "LOBBY":
                    r.sync_bots(carry_scores=True)

                elif r.phase == "STAGE_LOADING":
                    r.loading_elapsed += DT
                    r.timer = max(0.0, STAGE_LOADING_DURATION - r.loading_elapsed)
                    for p in human_list:
                        p["input"] = empty_input()
                        if p.get("isObserver") or p.get("isAdmin"):
                            r.loading_ready_ids.add(p["id"])

                    active_human_ids = {p["id"] for p in active_humans}
                    all_humans_ready = active_human_ids.issubset(r.loading_ready_ids)

                    if (
                        r.loading_elapsed >= STAGE_LOADING_DURATION and all_humans_ready
                    ) or r.loading_elapsed >= STAGE_LOADING_MAX_WAIT:
                        r.phase = "COUNTDOWN"
                        r.timer = COUNTDOWN_DURATION

                elif r.phase == "COUNTDOWN":
                    r.timer -= DT
                    if r.timer <= 0.0:
                        r.phase = "PLAYING"
                        r.timer = ROUND_DURATION

                elif r.phase == "PLAYING":
                    r.timer -= DT
                    all_entities = [
                        e for e in (human_list + r.bots) if not e.get("isObserver") and not e.get("isAdmin")
                    ]

                    if r.mode_index == 1:
                        for sw in r.sweepers:
                            sw["angle"] += sw["speed"] * DT

                        for sq in r.squeeze_walls:
                            sq["phase"] += sq["speed"] * DT
                            osc = (math.sin(sq["phase"]) + 1.0) * 0.5
                            sq["currentGap"] = round(64.0 + osc * (sq["baseGap"] - 64.0), 1)

                        r.boulder_spawn_timer += DT
                        if r.boulder_spawn_timer >= 1.35 and len(r.falling_boulders) < 8:
                            r.boulder_spawn_timer = 0.0
                            r.spawn_slope_boulder()

                        y_min_b = w["trackMin"] + 28.0
                        y_max_b = w["trackMax"] - 28.0
                        for bld in r.falling_boulders:
                            bld["x"] += bld["vx"] * DT
                            bld["y"] += bld["vy"] * DT
                            bld["angle"] += bld.get("spinSpeed", -6.0) * DT
                            if bld["y"] < y_min_b + bld["r"]:
                                bld["y"] = y_min_b + bld["r"]
                                bld["vy"] = abs(bld["vy"]) * random.uniform(0.85, 1.1)
                            elif bld["y"] > y_max_b - bld["r"]:
                                bld["y"] = y_max_b - bld["r"]
                                bld["vy"] = -abs(bld["vy"]) * random.uniform(0.85, 1.1)
                            if bld["x"] < STAGE1_SLOPE["xStart"] - 40.0:
                                bld["x"] = STAGE1_SLOPE["xEnd"] - random.uniform(10.0, 90.0)
                                bld["y"] = random.uniform(y_min_b + 14.0, y_max_b - 14.0)
                                bld["vx"] = random.uniform(-255.0, -145.0)
                                bld["vy"] = random.uniform(-125.0, 125.0)

                        r.turntable_angle += STAGE1_TURNTABLE["speed"] * DT
                        for pil in r.turntable_pillars:
                            ang_now = pil["baseAngle"] + r.turntable_angle
                            pil["x"] = round(STAGE1_TURNTABLE["x"] + math.cos(ang_now) * pil["dist"], 1)
                            pil["y"] = round(STAGE1_TURNTABLE["y"] + math.sin(ang_now) * pil["dist"], 1)

                    elif r.mode_index == 2:
                        bk = r.basket
                        for idx, b in enumerate(r.balls):
                            if b["scored"]:
                                continue
                            if b.get("pickupCooldown", 0.0) > 0.0:
                                b["pickupCooldown"] = max(0.0, b["pickupCooldown"] - DT)
                            if b["holderId"] is not None:
                                holder = next((e for e in all_entities if e["id"] == b["holderId"]), None)
                                if (
                                    not holder
                                    or holder.get("eliminated")
                                    or holder.get("isObserver")
                                    or holder.get("isAdmin")
                                ):
                                    b["holderId"] = None
                                    b["lastThrowerId"] = None
                                    b["thrown"] = False
                                continue

                            b["x"] += b["vx"] * DT
                            b["y"] += b["vy"] * DT
                            friction = (0.48 if b.get("thrown") else 0.14) ** DT
                            b["vx"] *= friction
                            b["vy"] *= friction

                            speed_now = math.hypot(b["vx"], b["vy"])
                            if speed_now < 110.0:
                                b["thrown"] = False

                            if b["x"] < 80.0 + b["r"]:
                                b["x"] = 80.0 + b["r"]
                                b["vx"] = abs(b["vx"]) * 0.72
                            elif b["x"] > w["width"] - 80.0 - b["r"]:
                                b["x"] = w["width"] - 80.0 - b["r"]
                                b["vx"] = -abs(b["vx"]) * 0.72

                            if b["y"] < w["trackMin"] + b["r"] + 10.0:
                                b["y"] = w["trackMin"] + b["r"] + 10.0
                                b["vy"] = abs(b["vy"]) * 0.72
                            elif b["y"] > w["trackMax"] - b["r"] - 10.0:
                                b["y"] = w["trackMax"] - b["r"] - 10.0
                                b["vy"] = -abs(b["vy"]) * 0.72

                            if speed_now >= 120.0 and math.hypot(b["x"] - bk["x"], b["y"] - bk["y"]) <= bk["r"]:
                                thrower = next(
                                    (e for e in all_entities if e["id"] == b.get("lastThrowerId")), None
                                )
                                if thrower:
                                    thrower["score"] += 150
                                r.emit_fx("finish", bk["x"], bk["y"], "#8AC926")
                                r.balls[idx] = make_random_ball(f"ball_{idx}_{random.randint(100, 999)}")
                                r.emit_fx("jump", r.balls[idx]["x"], r.balls[idx]["y"], "#FF9F1C")

                    elif r.mode_index == 3:
                        r.card_timer -= DT
                        if r.card_phase == "SHUFFLE":
                            if r.card_timer <= 0.0:
                                r.start_card_search_phase()
                        elif r.card_phase == "SEARCH_5S":
                            if r.card_timer <= 0.0:
                                r.resolve_card_round_elimination(all_entities)
                                alive_now = [
                                    e
                                    for e in all_entities
                                    if not e["eliminated"] and not e.get("isObserver") and not e.get("isAdmin")
                                ]
                                if r.card_round >= r.max_card_rounds or len(alive_now) <= 1:
                                    enter_podium(r, all_entities)
                                else:
                                    r.deal_card_round(r.card_round + 1)

                    elif r.mode_index == 4:
                        r.stage4_elapsed += DT
                        cur_rad = get_stage4_current_radius(r)
                        r.shrink_margin = round(max(0.0, STAGE4_ARENA["maxRadius"] - cur_rad), 1)

                    for ent in all_entities:
                        update_entity(r, ent, all_entities)

                    resolve_soft_entity_bounces(r, all_entities)

                    active_entities = [
                        e
                        for e in all_entities
                        if not e["eliminated"]
                        and not e.get("isObserver")
                        and not e.get("isAdmin")
                        and not is_hidden_after_finish(r, e)
                    ]
                    round_ended_early = False
                    if r.mode_index == 1:
                        round_ended_early = len(active_entities) == 0
                    elif r.mode_index == 3:
                        round_ended_early = len(active_entities) <= 1
                    elif r.mode_index == 4:
                        round_ended_early = len(active_entities) <= 1

                    if r.timer <= 0.0 or round_ended_early:
                        enter_podium(r, all_entities)

                elif r.phase == "PODIUM":
                    if not r.stay_on_podium and r.mode_index < 4 and r.round_number < 4:
                        r.timer -= DT
                        if r.timer <= 0.0:
                            r.round_number += 1
                            r.mode_index = r.round_number
                            r.reset_round(carry_scores=True)
                    else:
                        r.stay_on_podium = True
                        r.timer = 0.0

            human_list = list(r.players.values())
            active_humans = r.get_active_human_players()

            serialized_entities = [
                {
                    "id": e["id"],
                    "name": e["name"],
                    "isBot": e["isBot"],
                    "isAdmin": e["isAdmin"],
                    "isObserver": e.get("isObserver", False),
                    "x": round(e["x"], 1),
                    "y": round(e["y"], 1),
                    "z": round(e["z"], 1),
                    "vx": round(e["vx"]),
                    "vy": round(e["vy"]),
                    "facing": round(e["facing"], 2),
                    "dashCooldown": round(e["dashCooldown"], 1),
                    "dashTimer": e["dashTimer"] > 0.0,
                    "punchAnimTimer": e["punchAnimTimer"] > 0.0,
                    "slipTimer": e["slipTimer"] > 0.0,
                    "stunTimer": e["stunTimer"] > 0.0,
                    "idleWarning": e["idleWarning"],
                    "eliminated": e["eliminated"],
                    "finished": e["finished"],
                    "hiddenAfterFinish": is_hidden_after_finish(r, e),
                    "score": e["score"],
                    "seqIndex": e["seqIndex"],
                    "color": e["color"],
                    "accent": e["accent"],
                    "hat": e["hat"],
                }
                for e in (active_humans + r.bots)
                if not e.get("isObserver", False)
                and not e.get("isAdmin", False)
                and not e.get("eliminated", False)
                and not is_hidden_after_finish(r, e)
            ]

            online_roster = [
                {
                    "id": p["id"],
                    "name": p["name"],
                    "isAdmin": p["isAdmin"],
                    "isObserver": p.get("isObserver", False),
                    "isHost": p["id"] == r.host_id,
                    "score": p["score"],
                    "color": p["color"],
                    "accent": p["accent"],
                    "hat": p["hat"],
                    "status": (
                        "ADMIN SPEC"
                        if (p.get("isObserver") or p.get("isAdmin"))
                        else (
                            "FINIS"
                            if p["finished"]
                            else ("ELIMINASI" if p["eliminated"] else ("AFK!" if p["idleWarning"] else "ONLINE"))
                        )
                    ),
                }
                for p in sorted(active_humans, key=lambda item: -item["score"])
            ]

            fx_batch = r.pending_fx
            r.pending_fx = []
            just_elim_batch = list(r.just_eliminated_ids)
            r.just_eliminated_ids = []

            stage4_cur_rad = get_stage4_current_radius(r)
            rings_fallen = min(
                STAGE4_ARENA["totalRings"] - 1,
                max(0, int(r.stage4_elapsed // STAGE4_ARENA["collapseInterval"])),
            )
            active_rings = STAGE4_ARENA["totalRings"] - rings_fallen

            await broadcast_room(
                r,
                {
                    "type": "state",
                    "roomCode": r.room_code,
                    "roomName": r.room_name,
                    "isBotMode": r.is_bot_mode,
                    "botCount": len(r.bots),
                    "desiredBotCount": r.desired_bot_count,
                    "maxParticipants": MAX_PARTICIPANTS,
                    "minPlayers": MIN_ONLINE_PLAYERS,
                    "activePlayerCount": len(active_humans),
                    "hostId": r.host_id,
                    "phase": r.phase,
                    "loadingSessionKey": r.loading_session_key,
                    "modeIndex": r.mode_index,
                    "modeName": r.mode_name(),
                    "world": w,
                    "timer": max(0, math.ceil(r.timer)),
                    "roundNumber": r.round_number,
                    "winnerName": r.winner_name,
                    "standings": r.standings,
                    "stayOnPodium": bool(r.stay_on_podium or r.mode_index == 4 or r.round_number >= 4),
                    "sweepers": r.sweepers,
                    "squeezeWalls": r.squeeze_walls,
                    "bridge": STAGE1_BRIDGE,
                    "checkpoints": STAGE1_CHECKPOINTS,
                    "fallingBoulders": r.falling_boulders,
                    "turntable": {
                        "x": STAGE1_TURNTABLE["x"],
                        "y": STAGE1_TURNTABLE["y"],
                        "radius": STAGE1_TURNTABLE["radius"],
                        "angle": round(r.turntable_angle, 3),
                        "pillars": r.turntable_pillars,
                    },
                    "stage4Arena": {
                        "cx": STAGE4_ARENA["cx"],
                        "cy": STAGE4_ARENA["cy"],
                        "maxRadius": STAGE4_ARENA["maxRadius"],
                        "currentRadius": round(stage4_cur_rad, 1),
                        "totalRings": STAGE4_ARENA["totalRings"],
                        "activeRings": active_rings,
                        "collapseInterval": STAGE4_ARENA["collapseInterval"],
                        "nextCollapseIn": round(
                            max(
                                0.0,
                                STAGE4_ARENA["collapseInterval"]
                                - (r.stage4_elapsed % STAGE4_ARENA["collapseInterval"]),
                            ),
                            1,
                        ),
                    },
                    "balls": r.balls,
                    "basket": r.basket,
                    "panels": r.panels,
                    "cardBounds": r.card_bounds,
                    "targetIcon": r.target_icon,
                    "cardRound": r.card_round,
                    "maxCardRounds": r.max_card_rounds,
                    "cardPhase": r.card_phase,
                    "cardTimer": round(max(0.0, r.card_timer), 1),
                    "tvBig": r.tv_big,
                    "shrinkMargin": round(r.shrink_margin, 1),
                    "entities": serialized_entities,
                    "justEliminatedIds": just_elim_batch,
                    "onlinePlayers": online_roster,
                    "fx": fx_batch,
                },
            )

            elapsed = time.monotonic() - start_t
            await asyncio.sleep(max(0.0, DT - elapsed))
    except asyncio.CancelledError:
        pass


@app.on_event("startup")
async def on_startup() -> None:
    for r in rooms.values():
        asyncio.create_task(room_loop(r))


@app.get("/")
async def index():
    index_path = os.path.join(STATIC_DIR, "index.html")
    if os.path.exists(index_path):
        return FileResponse(index_path)
    return {"status": "ok", "message": "static/index.html belum ditemukan"}


def _cleanup_client_from_room(room: GameRoom | None, client_id: str) -> None:
    if not room:
        return
    room.clients.pop(client_id, None)
    room.players.pop(client_id, None)
    room.loading_ready_ids.discard(client_id)
    if room.host_id == client_id:
        rem = list(room.players.keys())
        room.host_id = rem[0] if rem else None
    room.sync_bots(carry_scores=True)


def _apply_player_role_in_room(
    room: GameRoom,
    client_id: str,
    name: str,
    as_admin: bool,
    carry_score: int = 0,
    prev_eliminated: bool = False,
    style_key: str | None = None,
) -> dict:
    final_admin = bool(as_admin)
    unique_name, _ = room.make_unique_player_name(name, exclude_id=client_id, is_admin=final_admin)
    idx = len(room.get_active_human_players())
    existing = room.players.get(client_id, {})
    resolved_style_key = style_key or existing.get("styleKey") or build_style_key(unique_name, fallback_id=client_id)
    ent = room.make_entity(
        client_id,
        unique_name,
        False,
        final_admin,
        idx,
        prev_score=carry_score,
        prev_eliminated=prev_eliminated,
        is_observer=final_admin,
        style_key=resolved_style_key,
    )
    if room.phase in ("COUNTDOWN", "PLAYING") and not final_admin:
        ent["eliminated"] = False
    room.players[client_id] = ent
    if final_admin and room.phase == "STAGE_LOADING":
        room.loading_ready_ids.add(client_id)
    room.sync_bots(carry_scores=True)
    return ent


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    client_id = f"p_{id(ws)}_{random.randint(100, 999)}"
    current_room: GameRoom | None = None

    await ws.send_json({"type": "rooms", "rooms": get_rooms_summary()})

    try:
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            msg_type = msg.get("type")

            if msg_type == "ping":
                await ws.send_json({"type": "pong"})

            elif msg_type == "list_rooms":
                await ws.send_json({"type": "rooms", "rooms": get_rooms_summary()})

            elif msg_type == "reconnect_room":
                clean_code = re.sub(r"[^A-Z0-9]", "", str(msg.get("roomCode", "")).upper())[:12]
                target_room = rooms.get(clean_code)
                if not target_room:
                    await ws.send_json(
                        {
                            "type": "reconnect_failed",
                            "message": "Sesi room sebelumnya sudah berakhir.",
                        }
                    )
                    continue

                raw_name = str(msg.get("name", "Player"))
                is_admin = parse_requested_admin(msg, raw_name)
                session_key = str(msg.get("sessionKey") or msg.get("clientSessionId") or "")

                _cleanup_client_from_room(current_room, client_id)
                current_room = target_room
                if not current_room.is_bot_mode and not current_room.host_id:
                    current_room.host_id = client_id

                sanitized_name = (
                    re.sub(r"[<>]", "", raw_name).strip()[:14]
                    or ("Admin" if is_admin else "Player")
                )
                style_key = build_style_key(sanitized_name, session_key=session_key, fallback_id=client_id)
                ent = _apply_player_role_in_room(
                    current_room,
                    client_id,
                    sanitized_name,
                    as_admin=is_admin,
                    style_key=style_key,
                )
                current_room.clients[client_id] = ws
                if current_room.phase == "STAGE_LOADING":
                    current_room.loading_ready_ids.add(client_id)

                is_host = (not current_room.is_bot_mode) and (current_room.host_id == client_id)

                await ws.send_json(
                    {
                        "type": "joined",
                        "id": client_id,
                        "name": ent["name"],
                        "color": ent["color"],
                        "accent": ent["accent"],
                        "hat": ent["hat"],
                        "roomCode": current_room.room_code,
                        "roomName": current_room.room_name,
                        "isBotMode": current_room.is_bot_mode,
                        "isAdmin": is_admin,
                        "isObserver": is_admin,
                        "isHost": is_host,
                        "isReconnect": True,
                        "world": get_world(current_room.mode_index),
                    }
                )

            elif msg_type in ("create_and_join", "join"):
                raw_name = str(msg.get("name", ""))
                is_admin = parse_requested_admin(msg, raw_name)
                session_key = str(msg.get("sessionKey") or msg.get("clientSessionId") or "")
                req_bot_count = msg.get("botCount")
                raw_code = str(msg.get("roomCode", "")).upper()
                clean_code = re.sub(r"[^A-Z0-9]", "", raw_code)[:12]

                if msg_type == "create_and_join":
                    if not clean_code:
                        clean_code = "".join(random.choices("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", k=5))
                    room_title = (
                        re.sub(r"[<>]", "", str(msg.get("roomName", "") or clean_code)).strip()[:20]
                        or clean_code
                    )
                    init_bots = max(0, min(MAX_BOTS, int(req_bot_count))) if req_bot_count is not None else 0
                    new_r = GameRoom(
                        clean_code,
                        room_title,
                        is_bot_mode=False,
                        host_id=client_id,
                        desired_bot_count=init_bots,
                    )
                    rooms[clean_code] = new_r
                    asyncio.create_task(room_loop(new_r))
                else:
                    matched_room = None
                    if clean_code:
                        if clean_code in rooms and not rooms[clean_code].is_bot_mode:
                            matched_room = rooms[clean_code]
                        else:
                            for r_obj in rooms.values():
                                if r_obj.is_bot_mode:
                                    continue
                                norm_name = re.sub(r"[^A-Z0-9]", "", str(r_obj.room_name or "").upper())[:12]
                                if norm_name == clean_code:
                                    matched_room = r_obj
                                    break

                    if not matched_room:
                        await ws.send_json(
                            {
                                "type": "room_not_found",
                                "message": f'Room "{raw_code.strip() or clean_code}" tidak ditemukan.',
                            }
                        )
                        continue
                    clean_code = matched_room.room_code

                _cleanup_client_from_room(current_room, client_id)
                current_room = rooms[clean_code]
                if not current_room.host_id:
                    current_room.host_id = client_id

                sanitized_name = re.sub(r"[<>]", "", raw_name).strip()[:14] or ("Admin" if is_admin else "Player")
                style_key = build_style_key(sanitized_name, session_key=session_key, fallback_id=client_id)
                ent = _apply_player_role_in_room(
                    current_room,
                    client_id,
                    sanitized_name,
                    as_admin=is_admin,
                    style_key=style_key,
                )
                current_room.clients[client_id] = ws
                is_host = current_room.host_id == client_id

                await ws.send_json(
                    {
                        "type": "joined",
                        "id": client_id,
                        "name": ent["name"],
                        "color": ent["color"],
                        "accent": ent["accent"],
                        "hat": ent["hat"],
                        "roomCode": current_room.room_code,
                        "roomName": current_room.room_name,
                        "isBotMode": False,
                        "isAdmin": is_admin,
                        "isObserver": is_admin,
                        "isHost": is_host,
                        "world": get_world(current_room.mode_index),
                    }
                )

            elif msg_type == "set_role" and current_room:
                p = current_room.players.get(client_id)
                if p:
                    new_admin = bool(msg.get("isAdmin", False)) or bool(msg.get("isObserver", False))
                    old_score = int(p.get("score", 0))
                    old_elim = bool(p.get("eliminated", False))
                    old_name = str(p.get("name", "Player"))
                    old_style_key = p.get("styleKey") or build_style_key(old_name, fallback_id=client_id)
                    if not new_admin and old_name.strip().lower().startswith("admin"):
                        old_name = "Player"
                    ent = _apply_player_role_in_room(
                        current_room,
                        client_id,
                        old_name,
                        as_admin=new_admin,
                        carry_score=old_score,
                        prev_eliminated=old_elim,
                        style_key=old_style_key,
                    )
                    await ws.send_json(
                        {
                            "type": "joined",
                            "id": client_id,
                            "name": ent["name"],
                            "color": ent["color"],
                            "accent": ent["accent"],
                            "hat": ent["hat"],
                            "roomCode": current_room.room_code,
                            "roomName": current_room.room_name,
                            "isBotMode": current_room.is_bot_mode,
                            "isAdmin": new_admin,
                            "isObserver": new_admin,
                            "isHost": current_room.host_id == client_id,
                            "world": get_world(current_room.mode_index),
                        }
                    )

            elif msg_type == "set_bot_count" and current_room:
                p = current_room.players.get(client_id)
                is_authorized = (client_id == current_room.host_id) or bool(p and p.get("isAdmin"))
                if is_authorized and current_room.phase == "LOBBY":
                    try:
                        val = int(msg.get("botCount", 0))
                    except (TypeError, ValueError):
                        val = 0
                    current_room.set_desired_bot_count(val, carry_scores=True)

            elif msg_type == "start_game" and current_room:
                p = current_room.players.get(client_id)
                is_authorized = (client_id == current_room.host_id) or bool(p and p.get("isAdmin"))
                if "botCount" in msg and msg.get("botCount") is not None:
                    try:
                        current_room.set_desired_bot_count(int(msg.get("botCount", 0)), carry_scores=True)
                    except (TypeError, ValueError):
                        pass

                if is_authorized and p and ("joinAsAdmin" in msg or "isAdmin" in msg or "isObserver" in msg):
                    req_adm = parse_requested_admin(msg, str(p.get("name", "Player")))
                    _apply_player_role_in_room(
                        current_room,
                        client_id,
                        str(p.get("name", "Player")),
                        as_admin=req_adm,
                        carry_score=int(p.get("score", 0)),
                        prev_eliminated=bool(p.get("eliminated", False)),
                        style_key=p.get("styleKey"),
                    )

                human_cnt = len(current_room.get_active_human_players())
                total_participants = human_cnt + len(current_room.bots)
                if is_authorized and current_room.phase == "LOBBY" and total_participants >= MIN_ONLINE_PLAYERS:
                    selected_mode = msg.get("modeIndex")
                    if selected_mode in (1, 2, 3, 4):
                        current_room.mode_index = int(selected_mode)
                        current_room.round_number = int(selected_mode)
                    else:
                        current_room.round_number = 1
                        current_room.mode_index = 1
                    current_room.reset_round(carry_scores=True)

            elif msg_type == "loading_done" and current_room:
                req_key = str(msg.get("sessionKey", ""))
                if current_room.phase == "STAGE_LOADING" and (
                    not req_key or req_key == current_room.loading_session_key
                ):
                    current_room.loading_ready_ids.add(client_id)

            elif msg_type == "leave_game" and current_room:
                p = current_room.players.get(client_id)
                if p and bool(msg.get("autoEliminate", False)):
                    eliminate_entity(current_room, p, None)
                _cleanup_client_from_room(current_room, client_id)
                current_room = None
                await ws.send_json({"type": "left_to_menu", "rooms": get_rooms_summary()})

            elif msg_type == "leave_to_menu" and current_room:
                _cleanup_client_from_room(current_room, client_id)
                current_room = None
                await ws.send_json({"type": "left_to_menu", "rooms": get_rooms_summary()})

            elif msg_type == "input" and current_room:
                p = current_room.players.get(client_id)
                if (
                    p
                    and not p.get("isObserver")
                    and not p.get("isAdmin")
                    and not p.get("eliminated")
                    and current_room.phase != "STAGE_LOADING"
                    and not is_hidden_after_finish(current_room, p)
                ):
                    if bool(msg.get("selfEliminate", False)) or bool(msg.get("eliminated", False)):
                        eliminate_entity(current_room, p, None)
                        continue
                    p["input"]["up"] = bool(msg.get("up", False))
                    p["input"]["down"] = bool(msg.get("down", False))
                    p["input"]["left"] = bool(msg.get("left", False))
                    p["input"]["right"] = bool(msg.get("right", False))
                    p["input"]["jump"] = bool(msg.get("jump", False))
                    p["input"]["dash"] = bool(msg.get("dash", False))
                    p["input"]["punch"] = bool(msg.get("punch", False))

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        _cleanup_client_from_room(current_room, client_id)


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", 8000))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False)
