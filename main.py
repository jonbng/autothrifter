import os
from functools import lru_cache
from typing import Annotated

from dotenv import load_dotenv
from fastapi import Depends, FastAPI
from supabase import AsyncClient, acreate_client

load_dotenv()

app = FastAPI(title="autothrifter")


@lru_cache
def _supabase_config() -> tuple[str, str]:
    url = os.environ["SUPABASE_URL"]
    key = os.environ["SUPABASE_SECRET_KEY"]
    return url, key


async def get_supabase() -> AsyncClient:
    url, key = _supabase_config()
    return await acreate_client(url, key)


SupabaseDep = Annotated[AsyncClient, Depends(get_supabase)]


@app.get("/")
def read_root():
    return {"status": "ok"}


@app.get("/health/supabase")
async def supabase_health(db: SupabaseDep):
    # Cheap round-trip: ask PostgREST for the current auth session.
    # Replace with a real table query once the schema exists.
    return {"connected": db is not None}
