"""Serve the Fieldshift API and the built Angular app on the same origin."""

from backend.app import create_app

app = create_app()
