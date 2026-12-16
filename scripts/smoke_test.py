#!/usr/bin/env python3
"""End-to-end check of a running app, through the gateway.

Usage: smoke_test.py [base URL]   (default http://127.0.0.1:8000)
"""
import json
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://127.0.0.1:8000"


def call(path, body=None, token=None, headers=None):
    headers = {"Content-Type": "application/json", **(headers or {})}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(f"{BASE}/api{path}", data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=10) as reply:
            return reply.status, json.load(reply)
    except urllib.error.HTTPError as err:
        return err.code, json.load(err)


def check(name, condition, detail=""):
    print(("PASS  " if condition else "FAIL  ") + name, "" if condition else detail)
    if not condition:
        sys.exit(1)


def new_user():
    email = f"smoke-{uuid.uuid4().hex[:12]}@example.com"
    user = {"name": "Smoke Test", "email": email, "password": "smoke-test-pw"}
    status, body = call("/users/register", user)
    check("register", status == 201, body)
    return user, body["token"]


user, token = new_user()
check("duplicate email is refused", call("/users/register", user)[0] == 409)
check("login", call("/users/login", user)[0] == 200)
check("wrong password is refused", call("/users/login", {**user, "password": "wrong-one"})[0] == 401)
check("orders need a login", call("/orders")[0] == 401)
check("X-User-Id cannot be forged", call("/orders", headers={"X-User-Id": "1"})[0] == 401)
check("fake token is refused", call("/orders", token=token[:-4] + "AAAA")[0] == 401)

status, restaurants = call("/restaurants")
check("list restaurants", status == 200 and len(restaurants) > 0, restaurants)
status, restaurant = call(f"/restaurants/{restaurants[0]['id']}")
check("restaurant menu", status == 200 and len(restaurant["menu"]) > 0, restaurant)
check("unknown restaurant is 404", call("/restaurants/99999999999999999999")[0] == 404)

item = restaurant["menu"][0]
order = {"restaurantId": restaurant["id"], "address": "1 Test Street",
         "items": [{"itemId": item["id"], "quantity": 2}]}
status, placed = call("/orders", order, token)
check("place order", status == 201 and placed["total"] == item["price"] * 2, placed)
check("bad order is refused", call("/orders", {**order, "items": []}, token)[0] == 400)

parcel = {"description": "Books", "pickup": "A", "dropoff": "B", "weightKg": 2.5}
status, booked = call("/parcels", parcel, token)
check("book parcel", status == 201 and booked["price"] == 10, booked)
check("bad parcel is refused", call("/parcels", {**parcel, "weightKg": 999}, token)[0] == 400)

check("order is listed", call("/orders", token=token)[1][0]["id"] == placed["id"])
check("parcel is listed", call("/parcels", token=token)[1][0]["id"] == booked["id"])

print("...   waiting for both deliveries to finish")
deadline = time.time() + 120
while True:
    deliveries = call("/deliveries", token=token)[1]
    notes = call("/notifications", token=token)[1]
    if len(deliveries) == 2 and all(d["status"] == "delivered" for d in deliveries) and len(notes) == 8:
        break
    if time.time() > deadline:
        check("deliveries finish", False, {"deliveries": deliveries, "notifications": notes})
    time.sleep(1)
check("deliveries finish", True)
check("8 notifications", len({n["message"] for n in notes}) == 8, notes)

_, other = new_user()
check("users cannot see each other's data",
      all(call(p, token=other)[1] == [] for p in ("/orders", "/parcels", "/deliveries", "/notifications")))
print("All checks passed")
