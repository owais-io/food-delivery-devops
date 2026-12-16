"""Restaurants: the list of restaurants and their menus, with sample data."""
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException

from common import add_common_routes, create_tables, make_pool, serve

pool = make_pool()

TABLES = """
CREATE TABLE IF NOT EXISTS restaurants (
    id      INT PRIMARY KEY,
    name    TEXT NOT NULL,
    cuisine TEXT NOT NULL,
    emoji   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS menu_items (
    id            INT PRIMARY KEY,
    restaurant_id INT NOT NULL REFERENCES restaurants(id),
    name          TEXT NOT NULL,
    price         NUMERIC(8,2) NOT NULL
);
"""
SAMPLE_DATA = """
INSERT INTO restaurants (id, name, cuisine, emoji) VALUES
    (1, 'Karahi House', 'Pakistani', '🍛'),
    (2, 'Napoli Pizza', 'Italian', '🍕'),
    (3, 'Burger Yard', 'Fast food', '🍔')
ON CONFLICT DO NOTHING;
INSERT INTO menu_items (id, restaurant_id, name, price) VALUES
    (1, 1, 'Chicken Karahi', 12.50),
    (2, 1, 'Beef Biryani', 9.00),
    (3, 1, 'Garlic Naan', 1.50),
    (4, 2, 'Margherita', 8.50),
    (5, 2, 'Pepperoni', 10.00),
    (6, 2, 'Tiramisu', 4.75),
    (7, 3, 'Classic Burger', 7.25),
    (8, 3, 'Loaded Fries', 4.50),
    (9, 3, 'Chocolate Shake', 3.95)
ON CONFLICT DO NOTHING;
"""


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await create_tables(pool, TABLES, SAMPLE_DATA)
    yield
    await pool.close()


app = FastAPI(title="restaurants", lifespan=lifespan)


async def is_ready() -> bool:
    async with pool.connection(timeout=2) as db:
        await db.execute("SELECT 1")
    return True


add_common_routes(app, is_ready)


@app.get("/restaurants")
async def list_restaurants():
    async with pool.connection() as db:
        return await (await db.execute("SELECT * FROM restaurants ORDER BY id")).fetchall()


@app.get("/restaurants/{restaurant_id}")
async def get_restaurant(restaurant_id: int):
    async with pool.connection() as db:
        # Compare as numeric so that an oversized id is "not found", not an error.
        restaurant = await (await db.execute(
            "SELECT * FROM restaurants WHERE id = %s::numeric", (restaurant_id,))).fetchone()
        if not restaurant:
            raise HTTPException(404, "restaurant not found")
        restaurant["menu"] = await (await db.execute(
            "SELECT id, name, price::float AS price FROM menu_items WHERE restaurant_id = %s ORDER BY id",
            (restaurant["id"],))).fetchall()
    return restaurant


if __name__ == "__main__":
    serve(app, 8002)
