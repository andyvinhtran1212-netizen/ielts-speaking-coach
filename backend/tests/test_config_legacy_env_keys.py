"""A backend/.env copied from an older .env.example must still load (H36)."""

from config import Settings


def test_legacy_google_tts_key_in_env_file_does_not_break_settings(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text("GOOGLE_APPLICATION_CREDENTIALS=./google-tts-key.json\n")
    settings = Settings(_env_file=str(env_file))
    assert settings.GOOGLE_APPLICATION_CREDENTIALS == "./google-tts-key.json"
